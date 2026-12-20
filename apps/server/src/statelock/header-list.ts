import { readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MOUNT_ROOT } from "@neo/shared";
import { HEADER_FILE, HEADER_FOLDER } from "./header-backup.js";

/**
 * Where the marker "the keyslots changed and no verified header backup was made since" is kept: next to neo's database, readable by
 * neo (the root CLI writes it, neo's Home item reads it).
 */
export const headerPendingPath = (dbPath: string): string =>
	join(dirname(dbPath), "header-backup.pending");

/**
 * The encrypted header backups on the share of the Docker backups, newest first, for the read-only list in Backups. neo only reads: the
 * files are made and replaced by `sudo neo-unlock passwd`. A share that is not set up or not mounted lists as empty.
 */
export async function listHeaderBackups(
	mount: string | null,
	mountRoot: string = MOUNT_ROOT,
): Promise<{
	where: string;
	copies: { name: string; at: number; bytes: number }[];
}> {
	if (!mount) return { where: "", copies: [] };
	const dir = join(mountRoot, mount, HEADER_FOLDER);
	const copies: { name: string; at: number; bytes: number }[] = [];
	for (const name of await readdir(dir).catch(() => [] as string[])) {
		if (!HEADER_FILE.test(name)) continue;
		const s = await stat(join(dir, name)).catch(() => null);
		if (s?.isFile())
			copies.push({ name, at: Math.round(s.mtimeMs), bytes: s.size });
	}
	copies.sort((a, b) => b.at - a.at);
	return { where: `${mount}/${HEADER_FOLDER}`, copies };
}
