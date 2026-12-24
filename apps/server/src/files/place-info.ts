// The question behind every rename, delete and move of this server's files: who uses these paths (`files.placeInfo`). It is
// the one place that answers it, so every way of changing a folder asks the same thing.
//
// A path is looked at as written and as it really lies: the links of the folders on its way are resolved, those of the
// folders in use as well (`resolve`, which follows nothing into a share that does not answer). What could not be looked at
// and may concern a chosen path makes the answer `unchecked`: it never reads as "nobody".
import { posix } from "node:path";
import {
	type FileAreas,
	FilePath,
	type FilePlaceInfo,
	folderKind,
	type ManagedFolder,
	usesOf,
} from "@neo/shared";
import { folderBackups, type WhereDeps } from "../storage/where.js";
import { managedFolders } from "./managed.js";
import type { FilesService } from "./service.js";
import { inTime, isIn, type Walked } from "./walk.js";

/**
 * The machines and Docker have this long to say what they use. The second computer gets 5 s for its containers, after which
 * its last list counts (boxed-docker.ts).
 */
const ANSWER_MS = 6000;

/** The share, the drive, or the first two folders of a path. */
const AREA = /^\/(?:(?:mnt|media)\/neo|[^/]+)\/[^/]+/;

export async function placeInfo(
	asked: readonly string[],
	o: {
		service: Pick<
			FilesService,
			"homePath" | "resolve" | "placePath" | "placePaths" | "avoided"
		>;
		areas: FileAreas;
		/** What the storage registry reads; absent without NAS storage. */
		where: ((home: string) => Promise<WhereDeps>) | undefined;
	},
): Promise<FilePlaceInfo> {
	const paths = [...new Set(asked)];
	const home = await o.service.homePath();
	let unchecked = false;
	const unread = () => {
		unchecked = true;
	};
	let folders: ManagedFolder[] = [];
	let backups: ReturnType<typeof folderBackups> = [];
	if (o.where) {
		const deps = await o.where(home);
		const { machines, containers, volumes } = deps;
		const answered = async <T>(answer: Promise<T>): Promise<T> => {
			const got = await inTime<T | null>(answer, ANSWER_MS, () => null);
			if (got === null) throw new Error("no answer in time");
			return got;
		};
		folders = await managedFolders(
			{
				...deps,
				avoid: o.service.avoided(),
				machines: machines && { list: () => answered(machines.list()) },
				containers: containers && { list: () => answered(containers.list()) },
				volumes: volumes && {
					...volumes,
					list: () => answered(volumes.list()),
				},
			},
			home,
			o.areas,
			unread,
			o.service.placePath("stacks"),
		);
		backups = folderBackups(deps.db);
	}

	const parents = paths.map((path) => posix.dirname(path));
	const inUse = [...folders, ...backups].map(({ path }) => path);
	// what is no path of a file (a machine's share may name anything) is nowhere, and would fail the call for all
	const wanted = [...new Set([...parents, ...inUse])].filter(
		(path) => FilePath.safeParse(path).success,
	);
	const walked = new Map<string, Walked>();
	try {
		for (const [i, found] of (await o.service.resolve(wanted)).entries())
			walked.set(wanted[i] as string, found);
	} catch {
		unread();
	}
	const realOf = (path: string) => walked.get(path)?.real ?? path;

	/**
	 * What of the file system stayed unseen when this path was looked at, if anything. A share that gives no answer is unseen
	 * as a whole. A folder the login user may not look into is one of the neo user's: its helper follows no link out of it,
	 * so the path as written is the whole story there. Anywhere else it is not.
	 */
	const unseen = (path: string): string | undefined => {
		const found = walked.get(path);
		if (found?.type === "silent" || found?.type === "avoided")
			return AREA.exec(found.real)?.[0] ?? found.real;
		if (
			found?.type === "denied" &&
			!o.service.placePaths.some((root) => isIn(root, found.real))
		)
			return found.real;
		return undefined;
	};
	if (parents.some((path) => unseen(path) !== undefined)) unread();

	const items = paths.map((path) => {
		// the last part stays: a change acts on a link itself, not on what it points at
		const real = posix.join(realOf(posix.dirname(path)), posix.basename(path));
		const there = folderKind(real, home, o.areas);
		return {
			path,
			real,
			kind: there === "yours" ? folderKind(path, home, o.areas) : there,
		};
	});

	// a folder in use that was not seen counts where it may lie: in, at or above what was chosen
	for (const { path } of folders) {
		const place = unseen(path);
		if (
			place !== undefined &&
			items.some(({ real }) => isIn(place, real) || isIn(real, place))
		)
			unread();
	}

	// by its written path (a change of a link on the way breaks it) and by where it really lies
	const both = <T extends { path: string }>(of: T[]): T[] =>
		of.flatMap((one) =>
			[...new Set([one.path, realOf(one.path)])].map((path) => ({
				...one,
				path,
			})),
		);
	const used = both(folders);
	const copied = both(backups);
	const users = new Map<string, FilePlaceInfo["users"][number]>();
	for (const item of items)
		for (const at of new Set([item.path, item.real])) {
			for (const use of usesOf(at, used))
				users.set(
					`${use.type}|${use.name}|${use.second ?? ""}|${use.path}`,
					use,
				);
			// a change inside a folder that is backed up is nothing to the backup
			for (const { name, path } of copied)
				if (isIn(at, path))
					users.set(`copied|${name}|${path}`, {
						type: "backup",
						name,
						path,
						copied: true,
					});
		}

	return { items, users: [...users.values()], unchecked };
}
