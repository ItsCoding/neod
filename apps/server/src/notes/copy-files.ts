import { createHash, randomBytes } from "node:crypto";
import { lstat, open, readFile, rename, unlink } from "node:fs/promises";
import { type createUnanswered, Unanswered } from "./backup-unanswered.js";
import { joinInside } from "./storage.js";

// The file calls the copy writers share (version-copies.ts, database-copies.ts), each under the writer's deadline.

/** A write that is not in place yet. */
export const TEMPORARY = /^\.tmp-[0-9a-f]{20}$/;

export const sha256 = (data: Uint8Array | string) =>
	createHash("sha256").update(data).digest("hex");

export const codeOf = (error: unknown) =>
	(error as NodeJS.ErrnoException)?.code;

/** `maxBytes`: a larger file is not one of the writer's. */
export function createCopyFiles(
	calls: ReturnType<typeof createUnanswered>,
	maxBytes: number,
) {
	const { io } = calls;

	const present = (path: string) =>
		io(lstat(path)).then(
			(info) => info,
			(error) => {
				if (codeOf(error) === "ENOENT") return null;
				throw error;
			},
		);

	/** The hash of the file at `path`; "" for something that is not a file of ours, null for nothing. */
	const hashAt = async (path: string): Promise<string | null> => {
		const info = await present(path);
		if (info === null) return null;
		if (!info.isFile() || info.size > maxBytes) return "";
		return sha256(await io(readFile(path)));
	};

	/** Writes `dir/name` in one step, by way of a temporary file in `tmpDir`. */
	async function write(
		tmpDir: string,
		dir: string,
		name: string,
		bytes: Buffer,
	) {
		const tmp = joinInside(tmpDir, `.tmp-${randomBytes(10).toString("hex")}`);
		const handle = await calls.ioLate(open(tmp, "wx", 0o600), (late) =>
			late.close(),
		);
		try {
			await io(handle.writeFile(bytes));
			// on disk before it is renamed into place
			await io(handle.sync());
			await io(handle.close());
			await io(rename(tmp, joinInside(dir, name)));
		} catch (error) {
			const tidy = async () => {
				// always closed: a handle that is collected while open ends the process
				await handle.close().catch(() => {});
				await unlink(tmp).catch(() => {});
			};
			// Behind a call that did not answer, only once it is back: a hung share gets no more calls.
			if (error instanceof Unanswered) void error.back.then(tidy);
			else await io(tidy()).catch(() => {});
			throw error;
		}
	}

	return { present, hashAt, write };
}
