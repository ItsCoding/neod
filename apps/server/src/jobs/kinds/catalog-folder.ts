import { chmod, lstat, mkdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { NormalisedAbsolutePath, ShareRelPath } from "@neo/shared";
import { z } from "zod";
import { defineJob } from "../service.js";

export const CatalogFolderParams = z.object({
	/** The location the App Store lists (the server's own list, never what the client sent). */
	root: NormalisedAbsolutePath,
	/** The folders to make below it. `$` is refused: Compose would read it as a variable. */
	rel: ShareRelPath.refine(
		(value) => value !== "" && !value.includes("$"),
		"not a folder name",
	),
	/** Instead of making them: remove the folder `rel` if it is empty (what a failed install made). */
	remove: z.boolean().optional(),
});
export type CatalogFolderParams = z.infer<typeof CatalogFolderParams>;

/** What is at `path`, without following a link there; null for nothing. */
const at = (path: string) =>
	lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});

/** Throws unless `what` is a folder itself. */
function assertFolder(
	path: string,
	what: { isSymbolicLink(): boolean; isDirectory(): boolean },
): void {
	if (what.isSymbolicLink())
		throw new Error(`${path} is a link; neod does not follow it`);
	if (!what.isDirectory()) throw new Error(`${path} is not a folder`);
}

async function removeEmpty(root: string, rel: string): Promise<boolean> {
	let path = root;
	for (const part of rel.split("/")) {
		path = join(path, part);
		const there = await at(path);
		if (!there) return false;
		assertFolder(path, there);
	}
	return rmdir(path).then(
		() => true,
		(error: NodeJS.ErrnoException) => {
			// something is in it now: it stays
			if (["ENOTEMPTY", "EEXIST", "ENOENT"].includes(error.code ?? ""))
				return false;
			throw error;
		},
	);
}

/**
 * "New folder" of the App Store: one level at a time below a location, never through a link or a file. A job because
 * neo.service sees `/srv` and the shares read-only, a job unit sees them as they are.
 */
export const catalogFolderJob = defineJob({
	kind: "catalog.folder",
	params: CatalogFolderParams,
	steps: (p) => [p.remove ? "Remove the empty folder" : "Make the folder"],
	target: (p) => p.rel.split("/").slice(-1)[0] ?? null,
	offline: true,
	readWritePaths: (p) => [p.root],
	async run(ctx) {
		const { root, rel, remove } = ctx.params;
		ctx.step(0, "running");
		if (remove) {
			const removed = await removeEmpty(root, rel);
			ctx.step(0, "done");
			return { removed };
		}
		let path = root;
		/** The folder asked for, as `device:inode`, when this run made it; else null. */
		let id: string | null = null;
		/** Every folder this run made, outermost first. */
		const created: string[] = [];
		for (const part of rel.split("/")) {
			ctx.signal.throwIfAborted();
			path = join(path, part);
			id = null;
			const there = await at(path);
			if (there) {
				assertFolder(path, there);
				continue;
			}
			try {
				await mkdir(path, { mode: 0o755 });
			} catch (error) {
				const { code } = error as NodeJS.ErrnoException;
				if (code === "EACCES" || code === "EPERM" || code === "EROFS")
					throw new Error(`neod may not make folders in ${join(path, "..")}`);
				throw error;
			}
			created.push(path);
			// A job unit runs with a closed umask.
			await chmod(path, 0o755);
			const { dev, ino } = await lstat(path, { bigint: true });
			id = `${dev}:${ino}`;
		}
		ctx.step(0, "done");
		return { path, id, created };
	},
});
