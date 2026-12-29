import { existsSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { dirname } from "node:path";
import { isUnder } from "@neo/shared";
import { type Space, spaceProblem } from "../machines/guard.js";
import type { DiskRooms } from "../machines/rooms.js";
import { readStorageSettings } from "../machines/storage-settings.js";
import { parseLsNodes } from "./browse/restic-json.js";
import type { BackupJobDeps } from "./docker/job-deps.js";
import { type ResticSetup, resticFailure, resticRun } from "./docker/restic.js";

// Room on this host's disk for what a backup job writes here (the mirror of another server, the staging of a restore, the staged
// database dumps). The rule is the one the machines use (`machines/guard.ts`): a copy must leave the reserve free (Disk > VM reserve),
// and the sentence is the same one. A job asks before it writes, and a job that streams (a dump) is given the budget to stop at.

export type StatFs = (path: string) => Space | Promise<Space>;

export interface SpaceDeps {
	/** The size of the file system of a folder (default: `statfs` of the nearest folder that exists). */
	statfs?: StatFs;
	/** Disk > VM reserve, in percent. */
	reservePercent: () => number;
}

/** The deps a backup job passes: its seam for tests and the owner's reserve setting. */
export const spaceDepsOf = (deps: BackupJobDeps): SpaceDeps => ({
	...(deps.statfs ? { statfs: deps.statfs } : {}),
	reservePercent: () => readStorageSettings(deps.stack.db).reservePercent,
});

/** The nearest folder at or above `path` that exists: a mirror is made by its first backup. */
function nearestExisting(path: string): string {
	let dir = path;
	while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
	return dir;
}

export async function diskSpace(path: string): Promise<Space> {
	const s = await statfs(nearestExisting(path));
	return {
		capacityBytes: s.blocks * s.bsize,
		availableBytes: s.bavail * s.bsize,
	};
}

/** Why `bytes` more cannot be written in `dir`'s file system without eating into the reserve, or null when they fit. */
export async function roomProblem(
	deps: SpaceDeps,
	dir: string,
	bytes: number,
): Promise<string | null> {
	const space = await (deps.statfs ?? diskSpace)(dir);
	return spaceProblem(space, bytes, deps.reservePercent(), space.promisedBytes);
}

/** How many bytes may still be written in `dir`'s file system before the reserve is reached (zero when it is reached already). */
export async function freeBudget(
	deps: SpaceDeps,
	dir: string,
): Promise<number> {
	const space = await (deps.statfs ?? diskSpace)(dir);
	const reserve = Math.floor(
		(space.capacityBytes * deps.reservePercent()) / 100,
	);
	return Math.max(
		0,
		space.availableBytes - (space.promisedBytes ?? 0) - reserve,
	);
}

/** `diskSpace` that also says what work in flight was promised on that file system. */
export const promisedSpace =
	(rooms: Pick<DiskRooms, "promisedAt">, space: StatFs = diskSpace): StatFs =>
	async (path) => {
		const found = await space(path);
		// asked last: from here to the answer of the caller nothing is waited for
		return { ...found, promisedBytes: rooms.promisedAt(path) };
	};

/**
 * How many bytes of files the given snapshot paths hold (`restic ls --recursive`, a folder with all that is below it). Overlapping
 * paths are counted twice, which only makes the check stricter. Throws when restic cannot list.
 */
export async function snapshotBytes(
	setup: ResticSetup,
	snapshotId: string,
	paths: readonly string[],
	signal?: AbortSignal,
): Promise<number> {
	let bytes = 0;
	const listed = await resticRun(
		setup,
		["ls", snapshotId, "--recursive", ...paths],
		{
			readOnlyRepo: true,
			json: true,
			...(signal ? { signal } : {}),
			onFullLine: (line) => {
				for (const node of parseLsNodes([line]))
					if (node.type === "file") bytes += node.size;
			},
		},
	);
	if (listed.code !== 0)
		throw new Error(resticFailure(listed.lines, listed.code));
	return bytes;
}

/**
 * Why a copy of `paths` of a snapshot may not be written into `destDir` (neo's restore area, on the disk that holds neo's database):
 * it must leave the reserve free (Disk > VM reserve). Null when it fits. The sentence says what was counted, so the owner knows what to
 * make room for (or to restore less).
 */
export async function copyRoomProblem(
	deps: SpaceDeps,
	setup: ResticSetup,
	snapshotId: string,
	paths: readonly string[],
	destDir: string,
	signal?: AbortSignal,
): Promise<string | null> {
	const bytes = await snapshotBytes(setup, snapshotId, paths, signal);
	const problem = await roomProblem(deps, destDir, bytes);
	return problem
		? `${problem}. A copy is written into neod's restore area on this host's disk; make room, or restore less of it`
		: null;
}

/** Why a job may not write a copy into `destDir`: a copy goes below neo's restore area and nowhere else (the job does not trust the server's choice). */
export function restoreAreaProblem(
	restoredRoot: string,
	destDir: string,
): string | null {
	return destDir !== restoredRoot && isUnder(destDir, restoredRoot)
		? null
		: "the folder for the copy is not inside neod's restore area";
}
