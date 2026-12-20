import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { idOf } from "./protocol.js";

/** The names of the two id files neo writes (and the file process reads) in the id folder. */
export const ROOT_ID_FILE = "root.id";
export const STAGING_ID_FILE = "staging.id";

export class StartupMismatch extends Error {
	constructor(
		readonly tree: "root" | "staging",
		detail: string,
	) {
		super(`The ${tree} folder is not the one neod expected (${detail})`);
		this.name = "StartupMismatch";
	}
}

/**
 * The start-up check of the file process. neo wrote, with `lstat` right after it made or checked the Drop root, the `dev:ino` of
 * each folder into the id folder (which the unit binds read-only). The folders this process sees must carry the same numbers:
 * if somebody swapped a folder or a link between neo's check and the moment systemd bound the folder into the unit, the
 * process would be looking at something else, so it refuses to start. A missing id file is a mismatch too.
 */
export async function checkStartupIds(options: {
	root: string;
	staging: string;
	idDir: string;
}): Promise<void> {
	for (const [tree, folder, file] of [
		["root", options.root, ROOT_ID_FILE],
		["staging", options.staging, STAGING_ID_FILE],
	] as const) {
		let expected: string;
		try {
			expected = (await readFile(join(options.idDir, file), "utf8")).trim();
		} catch {
			throw new StartupMismatch(tree, "no id file");
		}
		let info: Awaited<ReturnType<typeof lstat>>;
		try {
			info = await lstat(folder);
		} catch {
			throw new StartupMismatch(tree, "not there");
		}
		if (!info.isDirectory()) throw new StartupMismatch(tree, "not a folder");
		if (idOf(info) !== expected)
			throw new StartupMismatch(tree, "other folder");
	}
}
