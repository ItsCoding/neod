import { NormalisedAbsolutePath } from "@neo/shared";
import { z } from "zod";
import {
	type BackupJobDeps,
	envBackupJobDeps,
	passwordOf,
} from "../../backups/docker/job-deps.js";
import {
	type ResticSetup,
	resticFailure,
	resticRun,
} from "../../backups/docker/restic.js";
import { defineJob } from "../service.js";

export const BackupMaintainParams = z.object({
	runId: z.string().min(1).max(64),
	repoDir: NormalisedAbsolutePath,
	image: z.string().min(3).max(300),
	/** `prune` frees what forgotten snapshots held (weekly); a verification alone only checks. */
	prune: z.boolean(),
});
export type BackupMaintainParams = z.infer<typeof BackupMaintainParams>;

/** The share of the pack files `restic check` reads back and verifies each time (5 %). */
export const CHECK_SUBSET = "5%";

/** Weekly upkeep of the restic repository (4.4): prune what retention forgot, check the structure and 5 % of the data. */
export function createBackupMaintainJob(getDeps: () => BackupJobDeps) {
	return defineJob({
		kind: "backup.maintain",
		params: BackupMaintainParams,
		steps: (p) => (p.prune ? ["Prune", "Check"] : ["Check"]),
		target: () => "docker backups",
		async run(ctx) {
			const p = ctx.params;
			const deps = getDeps();
			const setup: ResticSetup = {
				docker: ctx.host.docker,
				image: p.image,
				repoDir: p.repoDir,
				cacheDir: deps.cacheDir,
				scratchDir: ctx.dir ?? deps.stack.tmpDir ?? "/tmp",
				password: passwordOf(deps),
				jobId: ctx.id,
			};
			let at = 0;
			if (p.prune) {
				ctx.step(at, "running");
				ctx.progress(null, "Prune");
				const pruned = await resticRun(setup, ["prune"], {
					signal: ctx.signal,
					onLine: (line) => ctx.log(line),
				});
				if (pruned.code !== 0)
					throw new Error(resticFailure(pruned.lines, pruned.code));
				ctx.step(at, "done");
				at += 1;
			}
			ctx.step(at, "running");
			ctx.progress(null, "Check");
			const checked = await resticRun(
				setup,
				["check", `--read-data-subset=${CHECK_SUBSET}`],
				{
					readOnlyRepo: true,
					signal: ctx.signal,
					onLine: (line) => ctx.log(line),
				},
			);
			if (checked.code !== 0) {
				ctx.step(at, "failed");
				throw new Error(
					`the repository check found a problem: ${resticFailure(checked.lines, checked.code)}`,
				);
			}
			ctx.step(at, "done");
			return { runId: p.runId, pruned: p.prune, checked: CHECK_SUBSET };
		},
	});
}

export const backupMaintainJob = createBackupMaintainJob(() =>
	envBackupJobDeps(),
);
