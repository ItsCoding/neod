import { rm } from "node:fs/promises";
import { join } from "node:path";
import { BackupId, NeoError, NormalisedAbsolutePath } from "@neo/shared";
import { z } from "zod";
import { verifyBackupDir } from "../../backups/manifest.js";
import {
	jobSetup,
	ResticRepoParams,
	restoreSnapshot,
	SNAPSHOT_ID,
	type VmResticJobDeps,
} from "../../backups/vm-restic.js";
import { defineJob } from "../service.js";

export const VmBackupVerifyParams = z.object({
	backupId: BackupId,
	/** The backup's folder, proven by the server to be inside the share (absent for a snapshot). */
	dir: NormalisedAbsolutePath.optional(),
	/** A backup that is a snapshot of the restic repository, and where its files are staged while they are read back. */
	restic: ResticRepoParams.optional(),
	snapshotId: z.string().regex(SNAPSHOT_ID).optional(),
	stagingDir: NormalisedAbsolutePath.optional(),
});
export type VmBackupVerifyParams = z.infer<typeof VmBackupVerifyParams>;

/**
 * Recomputes every checksum of a backup (4.3a) and fails with the files that differ. A folder is read where it is; a
 * snapshot is restored into a folder of the job (restic reads every file back and compares it with the repository) and
 * that folder is checked against the manifest's checksums, then removed.
 */
export function createVmBackupVerifyJob(
	deps: { resticDeps?: () => VmResticJobDeps; stagingRoot?: string } = {},
) {
	return defineJob({
		kind: "vm.backup.verify",
		params: VmBackupVerifyParams,
		steps: () => ["Check the files"],
		target: (p) => p.backupId,
		offline: true,
		async run(ctx) {
			const p = ctx.params;
			ctx.step(0, "running");
			let fetched: string | null = null;
			try {
				let dir = p.dir;
				if (p.restic) {
					if (!p.snapshotId)
						throw new NeoError(
							"INVALID",
							"The backup has no snapshot to check",
						);
					const setup = await jobSetup(p.restic, ctx, deps.resticDeps?.());
					fetched = join(
						p.stagingDir ??
							deps.stagingRoot ??
							process.env.NEO_STAGING_DIR ??
							"/var/lib/neo/staging",
						`${ctx.id}-verify`,
					);
					ctx.progress(0, "Reading the backup back from the repository");
					dir = await restoreSnapshot(setup, p.snapshotId, fetched, {
						verify: true,
						signal: ctx.signal,
					});
				}
				if (!dir) throw new NeoError("INVALID", "The backup has no folder");
				const result = await verifyBackupDir(dir, {
					allowStreamed: p.restic !== undefined,
					signal: ctx.signal,
					onProgress: (done, total) =>
						ctx.progress(
							(done / total) * 100,
							`Checked ${done} of ${total} files`,
						),
				});
				if (!result.ok)
					throw new NeoError(
						"INVALID",
						`The backup is damaged: ${result.problems.slice(0, 3).join("; ")}${result.problems.length > 3 ? ` (and ${result.problems.length - 3} more)` : ""}`,
					);
				if (result.streamed.length > 0)
					throw new NeoError(
						"UNAVAILABLE",
						"This neod cannot check streamed disks yet",
					);
				ctx.step(0, "done");
				return { files: result.manifest?.disks.length ?? 0 };
			} finally {
				if (fetched)
					await rm(fetched, { recursive: true, force: true }).catch(() => {});
			}
		},
	});
}

export const vmBackupVerifyJob = createVmBackupVerifyJob();
