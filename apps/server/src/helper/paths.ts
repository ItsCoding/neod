import { constants } from "node:fs";
import { type FileHandle, open, readlink, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { NeoError } from "@neo/shared";

/**
 * Where an open file descriptor really points. On Linux that is `/proc/self/fd/<n>`; tests on another system pass
 * their own. This is the check that cannot race: the descriptor is already open, so whatever the path becomes later,
 * this is the file that gets read.
 */
export type ResolveFd = (fd: number, expected: string) => Promise<string>;
export const procResolveFd: ResolveFd = (fd) => readlink(`/proc/self/fd/${fd}`);

export interface ConfinedFile {
	handle: FileHandle;
	size: number;
}

/**
 * Opens `<root>/<name><suffix>` for reading and proves that it is a regular file directly inside `root`:
 *  1. the name is one path component (no `/`, no NUL, not `.` or `..`);
 *  2. the path is opened with O_NOFOLLOW (a symlink as the last component fails with ELOOP) and O_NONBLOCK (a FIFO
 *     cannot hang the helper);
 *  3. `fstat` on the open descriptor says regular file;
 *  4. the descriptor's real path, read from /proc, is exactly `<realpath of root>/<name><suffix>`.
 * The caller reads through the returned handle only, never through the path again. Closes the handle on every refusal.
 */
export async function openConfined(
	root: string,
	name: string,
	suffix: string,
	resolveFd: ResolveFd = procResolveFd,
): Promise<ConfinedFile> {
	const file = `${name}${suffix}`;
	if (
		file === "" ||
		file === "." ||
		file === ".." ||
		file.includes("/") ||
		file.includes("\0") ||
		basename(file) !== file
	)
		throw new NeoError("INVALID", "Not a plain file name");
	let rootReal: string;
	try {
		rootReal = await realpath(root);
	} catch {
		throw new NeoError("NOT_FOUND", "Nothing there to read");
	}
	const expected = join(rootReal, file);
	let handle: FileHandle;
	try {
		handle = await open(
			expected,
			constants.O_RDONLY |
				constants.O_NOFOLLOW |
				constants.O_NONBLOCK |
				constants.O_NOCTTY,
		);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR")
			throw new NeoError("NOT_FOUND", "Nothing there to read");
		throw new NeoError("INVALID", "Not a regular file");
	}
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw new NeoError("INVALID", "Not a regular file");
		const actual = await resolveFd(handle.fd, expected).catch(() => "");
		if (actual !== expected || dirname(actual) !== rootReal)
			throw new NeoError("INVALID", "Not a regular file in the expected place");
		return { handle, size: info.size };
	} catch (error) {
		await handle.close().catch(() => {});
		throw error;
	}
}

/** The record of a move of the system to another disk (written by `install/tools/system-move/`, read by the helper). */
export const SYSTEM_MOVE_RECORD = "/etc/neo/system-move.json";
