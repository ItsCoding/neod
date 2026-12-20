import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { NormalisedAbsolutePath, ShareRelPath } from "@neo/shared";
import { z } from "zod";
import { defineJob } from "../service.js";

export const VmBackupFolderParams = z.object({
	/** The share's real folder, proven by the server (`confinedDir(mount, "")`). */
	root: NormalisedAbsolutePath,
	/** The folders to make below it, one level at a time. */
	rel: ShareRelPath.refine((value) => value !== "", "no folder named"),
});
export type VmBackupFolderParams = z.infer<typeof VmBackupFolderParams>;

/**
 * Makes the folders of a machine's backups on a share (0700, one level at a time; one that is there stays as it is).
 *
 * This is a job, not a `mkdir` in the server: neo.service sees a share that was already mounted when it started as
 * read-only (its mount namespace is a copy), while a job unit starts from the host's namespace and sees the share as
 * it is. After a reboot the shares are mounted before neo.service starts, so this is the normal state.
 */
export const vmBackupFolderJob = defineJob({
	kind: "vm.backup.folder",
	params: VmBackupFolderParams,
	steps: () => ["Make the backup folder"],
	target: (p) => p.rel.split("/").slice(-1)[0] ?? null,
	offline: true,
	readWritePaths: (p) => [p.root],
	async run(ctx) {
		const { root, rel } = ctx.params;
		ctx.step(0, "running");
		let at = root;
		for (const part of rel.split("/")) {
			ctx.signal.throwIfAborted();
			at = join(at, part);
			try {
				await mkdir(at, { mode: 0o700 });
				await chmod(at, 0o700);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}
		ctx.step(0, "done");
		return { rel };
	},
});
