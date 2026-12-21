import { chmod, chown, lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
	EMPTY_STORAGE_LAYOUT,
	type StorageLayout,
	type TakeoutLocation,
	takeoutRunsAsLogin,
	takeoutWorkerUser,
} from "@neo/shared";
import { z } from "zod";
import { groupId } from "../icloud/run-folders.js";
import type { TakeoutDeps } from "./paths.js";

// Who the import's worker is. The copy in the login user's home folder (or on the Home share) must belong to the login user, so
// the container runs as that user with the group `neo-stacks`; every other copy is written as neo. The index it keeps in neo's state
// has one writer per run, so every run of the import (survey, report, repair, duplicates) is the same user. The server works the
// ids out when it starts a job (it can ask the file helper; a job unit cannot look into the home folder) and puts them in the
// job's parameters; the job never takes them from anywhere else.

/** The parameters every Takeout job may carry. `0` is never accepted: the worker is never root. */
export const WhoParams = {
	user: z
		.string()
		.regex(/^[1-9]\d{0,9}:[1-9]\d{0,9}$/)
		.optional(),
	groupAdd: z.array(z.number().int().min(1).max(2147483647)).max(4).optional(),
};

export interface Who {
	user: string;
	groupAdd: number[];
}

/** The identity a job was given; null: the job's own (neo's). */
export function whoOf(params: unknown): Who | null {
	const parsed = z.strictObject(WhoParams).safeParse(
		typeof params === "object" && params !== null
			? {
					user: (params as Record<string, unknown>).user,
					groupAdd: (params as Record<string, unknown>).groupAdd,
				}
			: {},
	);
	if (!parsed.success || !parsed.data.user || !parsed.data.groupAdd?.length)
		return null;
	return { user: parsed.data.user, groupAdd: parsed.data.groupAdd };
}

export interface WhoDeps {
	paths: TakeoutDeps;
	/** The storage layout (which share is the Home share). */
	layout: () => StorageLayout;
	/** `<uid>:<gid>` of neo. */
	neoUser: string;
	/** The id of the group `neo-stacks`; null: there is none. */
	stacksGid: () => Promise<number | null>;
}

export const defaultWhoDeps = (paths: TakeoutDeps): WhoDeps => ({
	paths,
	layout: () => EMPTY_STORAGE_LAYOUT,
	neoUser: `${process.getuid?.() ?? 65534}:${process.getgid?.() ?? 65534}`,
	stacksGid: () => groupId("neo-stacks"),
});

/**
 * The job parameters that say who the worker is: nothing for neo, `user` and `groupAdd` for the login user. The file helper is asked
 * only when the copy is the login user's (a copy on another share runs when it is down). Throws `RangeError` when an id is missing
 * or is 0.
 */
export async function planWho(
	d: WhoDeps,
	archive: TakeoutLocation,
): Promise<{ user?: string; groupAdd?: number[] }> {
	const layout = d.layout();
	if (!takeoutRunsAsLogin(archive, layout)) return {};
	return loginWho(d);
}

/** The login user with the group `neo-stacks`; throws `RangeError` when an id is missing or is 0. */
export async function loginWho(
	d: WhoDeps,
): Promise<{ user: string; groupAdd: number[] }> {
	const login = d.paths.home ? await d.paths.home.targets.home() : null;
	return takeoutWorkerUser(
		{ place: "home", share: null, folder: "x" },
		EMPTY_STORAGE_LAYOUT,
		{
			neo: d.neoUser,
			login: { uid: login?.uid ?? 0, gid: login?.gid ?? 0 },
			stacksGid: (await d.stacksGid()) ?? 0,
		},
	);
}

/**
 * The group a folder was shared with (`shareTree`: neo's, setgid, group read, write and enter), or undefined when it was not. A run
 * as neo joins this group, so that it can write what the login user's worker made there (the index is one state for both).
 */
export async function sharedGroupOf(
	folder: string,
): Promise<number | undefined> {
	const info = await lstat(folder).catch(() => null);
	if (
		!info ||
		!info.isDirectory() ||
		info.isSymbolicLink() ||
		info.uid !== process.getuid?.() ||
		(info.mode & 0o2070) !== 0o2070 ||
		info.gid < 1
	)
		return undefined;
	return info.gid;
}

/**
 * A folder neo owns that a worker running as another user must write: group `neo-stacks`, mode 2770 (setgid, so what it makes has
 * the group too). A file neo owns gets group read and write. What the worker made is its own (and made group-writable by the worker
 * itself, which is told `sharedState`); a link is never followed.
 */
export async function shareTree(
	root: string,
	gid: number,
	depth = 0,
): Promise<void> {
	const info = await lstat(root).catch(() => null);
	if (!info || info.isSymbolicLink() || depth > 8) return;
	const mine = info.uid === process.getuid?.();
	if (info.isDirectory()) {
		if (mine) {
			await chown(root, -1, gid).catch(() => undefined);
			await chmod(root, 0o2770).catch(() => undefined);
		}
		for (const name of await readdir(root))
			await shareTree(join(root, name), gid, depth + 1);
	} else if (info.isFile() && mine) {
		await chown(root, -1, gid).catch(() => undefined);
		await chmod(root, 0o660).catch(() => undefined);
	}
}
