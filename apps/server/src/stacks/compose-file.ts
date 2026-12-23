import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	fchmodSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const sha256Hex = (text: string): string =>
	createHash("sha256").update(text).digest("hex");

/**
 * Writes a file atomically (a temporary file in the same folder, then a rename) with an explicit mode: the process
 * umask (a job unit runs with 0077) must not decide it. The folder is made when it is missing (`dirMode`).
 */
export function writeFileAtomic(
	path: string,
	text: string,
	/** `durable`: synced before and after the rename, so that a power cut leaves the old file or the whole new one. */
	opts: { mode: number; dirMode?: number; durable?: boolean },
): void {
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true, mode: opts.dirMode ?? 0o700 });
	const tmp = join(dir, `.${randomBytes(6).toString("hex")}.tmp`);
	try {
		// always a new file, and its mode is set on the open file: another program may write in the folder
		const fd = openSync(tmp, "wx", opts.mode);
		try {
			writeFileSync(fd, text);
			fchmodSync(fd, opts.mode);
			if (opts.durable) fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(tmp, path);
		if (opts.durable) sync(dir);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}

function sync(path: string): void {
	const fd = openSync(path, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

/** Reads a text file; null when it is not there. */
export function readTextOrNull(path: string): string | null {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/** The project folder of an inline stack: the folder is group `neo` writable (2775), the compose file 0664. */
export const PROJECT_DIR_MODE = 0o2775;
export const COMPOSE_FILE_MODE = 0o664;

export function writeComposeFile(path: string, text: string): void {
	const dir = dirname(path);
	// The setgid bit is not part of the mode given to mkdir (a host may refuse it with EPERM, as the dev target's
	// kernel does); the folder is made 0775 and then chmod'ed. The mode is masked by the umask too: say it again.
	mkdirSync(dir, { recursive: true, mode: PROJECT_DIR_MODE & 0o777 });
	try {
		chmodSync(dir, PROJECT_DIR_MODE);
	} catch {
		// a folder neo does not own (a directory source is never written; this is for inline and git folders)
	}
	writeFileAtomic(path, text, {
		mode: COMPOSE_FILE_MODE,
		dirMode: PROJECT_DIR_MODE & 0o777,
	});
}
