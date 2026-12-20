import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

// The local mirror of a server item (B6): rsync pulls the server's folders into `<mirror root>/<item>/` (each below its own path),
// then restic takes a snapshot of that folder. The mirror is private (0700, neo's user), keeps the owners and modes of the server in
// extended attributes (`--fake-super`) and only ever holds what the item says today: `pruneMirror` removes the rest before a pull.

export const DEFAULT_MIRROR_ROOT = "/var/lib/neo/backups/mirror";

export const mirrorRoot = (
	env: Record<string, string | undefined> = process.env,
): string => env.NEO_MIRROR_DIR || DEFAULT_MIRROR_ROOT;

const ITEM = /^[a-z0-9][a-z0-9-]{0,79}$/;

/** Where an item's mirror is. The id is checked: it becomes a folder name. */
export function mirrorDirOf(root: string, itemId: string): string {
	if (!ITEM.test(itemId)) throw new Error("not a valid item id");
	return join(root, itemId);
}

/** Where the dumps and the manifest of an item are staged for the snapshot (a sibling of the mirror; item ids hold no dot). */
export function stageDirOf(root: string, itemId: string): string {
	if (!ITEM.test(itemId)) throw new Error("not a valid item id");
	return join(root, `${itemId}.stage`);
}

/** `dir` and its parents up to `root` exist, owned by neo, mode 0700. */
export async function privateDir(root: string, dir: string): Promise<void> {
	if (dir !== root && !dir.startsWith(`${root}/`))
		throw new Error("the folder is outside the mirror");
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await chmod(root, 0o700);
	await chmod(dir, 0o700);
}

/** Empties a staging folder (made when missing). */
export async function freshDir(root: string, dir: string): Promise<void> {
	await rm(dir, { recursive: true, force: true });
	await privateDir(root, dir);
}

/**
 * Removes from `dir` everything that is not part of one of the wanted server paths (`/data/x` is kept as `dir/data/x`): what the
 * owner took out of the item, and what an earlier version of it held. A parent of a wanted path is entered, never removed.
 */
export async function pruneMirror(
	dir: string,
	wanted: readonly string[],
): Promise<void> {
	const walk = async (here: string, at: string) => {
		for (const name of await readdir(here)) {
			const path = `${at}/${name}`;
			const full = join(here, name);
			if (wanted.some((w) => path === w || path.startsWith(`${w}/`))) continue;
			const isParent = wanted.some((w) => w.startsWith(`${path}/`));
			const info = await lstat(full);
			if (isParent && info.isDirectory()) await walk(full, path);
			else await rm(full, { recursive: true, force: true });
		}
	};
	await walk(dir, "");
}

/** The size of a folder in bytes (`du -sk`), or null when it cannot be read. */
export function folderBytes(dir: string): Promise<number | null> {
	return new Promise((resolve) => {
		execFile(
			"du",
			["-sk", "--", dir],
			{ timeout: 60_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
			(error, stdout) => {
				if (error && !stdout) return resolve(null);
				const kib = Number.parseInt(stdout.split("\t")[0] ?? "", 10);
				resolve(Number.isFinite(kib) ? kib * 1024 : null);
			},
		);
	});
}
