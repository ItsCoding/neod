// The question behind every rename, delete and move of this server's files: who uses these paths (`files.placeInfo`). It is
// the one place that answers it, so every way of changing a folder asks the same thing.
//
// A path is looked at as written and as it really lies: the links of the folders on its way are resolved, those of the
// folders in use as well (`resolve`, which follows nothing into a share that does not answer). Whatever could not be looked
// at makes the answer `unchecked`: it never reads as "nobody".
import { posix } from "node:path";
import {
	type FileAreas,
	type FilePlaceInfo,
	folderKind,
	type ManagedFolder,
	usesOf,
} from "@neo/shared";
import type { WhereDeps } from "../storage/where.js";
import { managedFolders } from "./managed.js";
import type { FilesService } from "./service.js";
import { inTime, isIn, type Walked } from "./walk.js";

/** The machines and Docker have this long to say what they use. */
const ANSWER_MS = 3000;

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
		answerMs?: number;
	},
): Promise<FilePlaceInfo> {
	const paths = [...new Set(asked)];
	const home = await o.service.homePath();
	let unchecked = false;
	let folders: ManagedFolder[] = [];
	if (o.where) {
		const deps = await o.where(home);
		const { machines, containers } = deps;
		const answered = async <T>(answer: Promise<T>): Promise<T> => {
			const got = await inTime<T | null>(
				answer,
				o.answerMs ?? ANSWER_MS,
				() => null,
			);
			if (got === null) throw new Error("no answer in time");
			return got;
		};
		folders = await managedFolders(
			{
				...deps,
				avoid: o.service.avoided(),
				machines: machines && { list: () => answered(machines.list()) },
				containers: containers && { list: () => answered(containers.list()) },
			},
			home,
			o.areas,
			() => {
				unchecked = true;
			},
			o.service.placePath("stacks"),
		);
	}

	const wanted = [
		...new Set([
			...paths.map((path) => posix.dirname(path)),
			...folders.map((folder) => folder.path),
		]),
	];
	const walked = new Map<string, Walked>();
	try {
		for (const [i, found] of (await o.service.resolve(wanted)).entries())
			walked.set(wanted[i] as string, found);
	} catch {
		unchecked = true;
	}

	// A folder the login user may not look into is one of the neo user's: its helper follows no link out of it, so the path
	// as written is the whole story there. Anywhere else it is not.
	const blind = (found: Walked | undefined) =>
		!found ||
		found.type === "silent" ||
		found.type === "avoided" ||
		(found.type === "denied" &&
			!o.service.placePaths.some((root) => isIn(root, found.real)));
	// a folder in use that could not be looked at may lead to what was chosen
	if (folders.some((folder) => blind(walked.get(folder.path))))
		unchecked = true;
	const items = paths.map((path) => {
		const parent = walked.get(posix.dirname(path));
		if (blind(parent)) unchecked = true;
		// the last part stays: a change acts on a link itself, not on what it points at
		const real = parent ? posix.join(parent.real, posix.basename(path)) : path;
		const there = folderKind(real, home, o.areas);
		return {
			path,
			real,
			kind: there === "yours" ? folderKind(path, home, o.areas) : there,
		};
	});

	// a folder in use by its written path (a change of a link on the way breaks it) and by where it really lies
	const used = [
		...folders,
		...folders.flatMap((folder) => {
			const found = walked.get(folder.path);
			return found && found.real !== folder.path
				? [{ ...folder, path: found.real }]
				: [];
		}),
	];
	const users = new Map<string, FilePlaceInfo["users"][number]>();
	for (const { path, real } of items)
		for (const use of [...usesOf(path, used), ...usesOf(real, used)])
			users.set(`${use.type}|${use.name}|${use.second ?? ""}|${use.path}`, use);

	return { items, users: [...users.values()], unchecked };
}
