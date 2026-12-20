import { lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import { ExportFileName, NeoError, NormalisedAbsolutePath } from "@neo/shared";
import { z } from "zod";
import { type NasRules, validateNasPath } from "../../iso/nas.js";
import { defineJob } from "../service.js";

export const VmExportRemoveParams = z.object({
	/** The NAS folder the router saw; the job checks it again when it starts. */
	nasDir: NormalisedAbsolutePath,
	/** One export file name (`<machine>-<disk>-<stamp>.<ext>`), never a path. */
	file: ExportFileName,
});
export type VmExportRemoveParams = z.infer<typeof VmExportRemoveParams>;

/**
 * Removes one old, unencrypted disk export from the NAS folder. A job, not an `rm` in the server: neo.service sees a share
 * that was mounted when it started as read-only, a job unit starts from the host's mount namespace (see `vm.backup.folder`).
 * Only a regular file whose name is an export name, never a link.
 */
export function createVmExportRemoveJob(deps: { nas?: NasRules } = {}) {
	return defineJob({
		kind: "vm.export.remove",
		params: VmExportRemoveParams,
		steps: () => ["Remove the file"],
		target: (p) => p.file,
		offline: true,
		readWritePaths: (p) => [p.nasDir],
		async run(ctx) {
			const p = ctx.params;
			ctx.step(0, "running");
			const dir = await validateNasPath(p.nasDir, deps.nas);
			const path = join(dir, p.file);
			const info = await lstat(path).catch(() => null);
			if (!info?.isFile())
				throw new NeoError("NOT_FOUND", `No export file named ${p.file}`);
			await rm(path, { force: true });
			ctx.step(0, "done");
			return { file: p.file };
		},
	});
}

export const vmExportRemoveJob = createVmExportRemoveJob();
