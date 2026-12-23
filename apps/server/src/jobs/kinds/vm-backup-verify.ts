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
import { streamDiskFromRestic } from "../../backups/vm-stream.js";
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
			let setup: Awaited<ReturnType<typeof jobSetup>> | null = null;
			try {
				let dir = p.dir;
				if (p.restic) {
					if (!p.snapshotId)
						throw new NeoError(
							"INVALID",
							"The backup has no snapshot to check",
						);
					setup = await jobSetup(p.restic, ctx, deps.resticDeps?.());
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
				const damaged = (problems: string[]) =>
					new NeoError(
						"INVALID",
						`The backup is damaged: ${problems.slice(0, 3).join("; ")}${problems.length > 3 ? ` (and ${problems.length - 3} more)` : ""}`,
					);
				if (!result.ok) throw damaged(result.problems);
				// streamed disks are read back from the repository and compared with the manifest; nothing is written
				const problems: string[] = [];
				for (const disk of result.streamed) {
					// only a snapshot's manifest may name parts (`allowStreamed`), and a snapshot comes with its setup
					if (!setup) break;
					const say = (bytes: number) => {
						const percent = Math.floor((bytes / Math.max(disk.bytes, 1)) * 100);
						ctx.progress(percent, `Checking ${disk.target}, ${percent} %`);
					};
					try {
						const read = await streamDiskFromRestic({
							setup: { ...setup, docker: ctx.host.docker },
							snapshotId: disk.snapshot,
							filename: disk.file,
							signal: ctx.signal,
							onBytes: say,
						});
						if (read.bytes !== disk.bytes || read.sha256 !== disk.sha256)
							problems.push(`${disk.file} does not match its manifest`);
					} catch (error) {
						ctx.signal.throwIfAborted();
						problems.push(
							`${disk.file} cannot be read: ${error instanceof Error ? error.message : "?"}`,
						);
					}
				}
				if (problems.length > 0) throw damaged(problems);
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
