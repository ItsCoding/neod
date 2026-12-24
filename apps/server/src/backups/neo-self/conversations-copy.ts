import {
	chmod,
	copyFile,
	mkdir,
	readdir,
	rm,
	stat,
	statfs,
} from "node:fs/promises";
import { join } from "node:path";

// Memory's conversations on a NAS are read by neod itself, not by the backup's container: that one reads as root, which a
// NAS may refuse, and a folder it cannot read would fail the whole backup. neod copies what it can read (sealed files, as
// they are stored) into the run's staging folder on its own disk; the run removes it with that folder.

/** What the copy leaves free on neod's own disk. */
export const COPY_ROOM_KEPT = 1024 ** 3;

export type CopyOutcome = "all" | "some" | "no-room" | "none";

const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const gone = (error: unknown) => code(error) === "ENOENT";
const full = (error: unknown) =>
	["ENOSPC", "EDQUOT"].includes(code(error) ?? "");

/**
 * Copies the plain files of `from` into `into` (folders 0700, files 0600). "some": parts could not be read and are not
 * there; "none": the folder itself could not be read; "no-room": nothing was copied. A file that goes while this runs
 * was deleted and is not missed.
 */
export async function copyConversations(
	from: string,
	into: string,
	options: { signal?: AbortSignal; free?: typeof statfs } = {},
): Promise<CopyOutcome> {
	const files: { path: string; size: number }[] = [];
	const folders: string[] = [];
	let unread = false;
	const walk = async (below: string): Promise<void> => {
		options.signal?.throwIfAborted();
		let entries: import("node:fs").Dirent[];
		try {
			entries = await readdir(join(from, below), { withFileTypes: true });
		} catch (error) {
			if (below === "") throw error;
			if (!gone(error)) unread = true;
			return;
		}
		for (const entry of entries) {
			const path = join(below, entry.name);
			if (entry.isDirectory()) {
				folders.push(path);
				await walk(path);
			} else if (entry.isFile())
				try {
					files.push({ path, size: (await stat(join(from, path))).size });
				} catch (error) {
					if (!gone(error)) unread = true;
				}
		}
	};
	try {
		await walk("");
	} catch {
		options.signal?.throwIfAborted();
		return "none";
	}
	await mkdir(into, { mode: 0o700 });
	const { bsize, bavail } = await (options.free ?? statfs)(into);
	const need = files.reduce((sum, file) => sum + file.size, 0);
	if (need > bsize * bavail - COPY_ROOM_KEPT) return "no-room";
	try {
		for (const folder of folders)
			await mkdir(join(into, folder), { recursive: true, mode: 0o700 });
		for (const file of files) {
			options.signal?.throwIfAborted();
			const to = join(into, file.path);
			try {
				await copyFile(join(from, file.path), to);
				await chmod(to, 0o600);
			} catch (error) {
				// half a file is not the file
				await rm(to, { force: true });
				if (full(error)) throw error;
				if (!gone(error)) unread = true;
			}
		}
	} catch (error) {
		// neod's disk filled up while this ran: the rest of the backup still has to go through
		if (!full(error)) throw error;
		await rm(into, { recursive: true, force: true });
		return "no-room";
	}
	return unread ? "some" : "all";
}
