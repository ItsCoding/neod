import { lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	BackupItemId,
	itemTag,
	NEO_SELF_RESULT_FILE,
	NeoSelfStagedMeta,
	NeoSelfStagingId,
	NormalisedAbsolutePath,
} from "@neo/shared";
import { z } from "zod";
import { signEverybodyOut } from "../../auth/sign-outs.js";
import { defineJob } from "../../jobs/service.js";
import { type BackupJobDeps, envBackupJobDeps } from "../docker/job-deps.js";
import {
	resticFailure,
	resticLabels,
	resticRun,
	resticSnapshot,
} from "../docker/restic.js";
import { GIVE_TO_NEO_SCRIPT } from "../folders/jobs.js";
import { setupOf } from "./backup.js";
import { restoreConversations } from "./conversations-stream.js";
import { peekSwapResult } from "./report.js";
import { runningStacks, stopStacksForSwap } from "./stacks.js";
import { BEFORE_PREFIX, preflightSwap, SwapRefused } from "./swap.js";

// The restore of neo (milestone B2), always from a snapshot into a folder of neo's own: as a copy to look at
// (`/var/lib/neo/restored/neo-<stamp>/`), or in place, where the folder is the run's staging folder and the root helper swaps its
// content in (`neo.self.restore`). restic writes the snapshot's own paths below its target, so the tree is `<folder>/neo-self/...`.

const Common = {
	itemId: BackupItemId,
	/** The `backup_run` row this job reports into. */
	runId: z.string().min(1).max(64),
	repoDir: NormalisedAbsolutePath,
	image: z.string().min(3).max(300),
	snapshotId: z.string().regex(/^[a-f0-9]{8,64}$/),
};

/** Said when the backup has them and they could not be had: everything else is restored. */
export const CONVERSATIONS_NOT_READ =
	"The conversations of Memory in this backup could not be read, so they are not among what was restored";

const STAGED_RESTORE = /^\/.+\/neo-self\/[0-9]{8}-[0-9]{4}(-[0-9]{1,3})?$/;

export const NeoRestoreParams = z.discriminatedUnion("target", [
	z.strictObject({
		...Common,
		target: z.literal("copy"),
		/** `/var/lib/neo/restored/neo-<stamp>`. */
		destDir: NormalisedAbsolutePath,
	}),
	z.strictObject({
		...Common,
		target: z.literal("in-place"),
		stagingId: NeoSelfStagingId,
		/** `<staging root>/neo-self/<staging id>`: the restored snapshot waits here for the swap. */
		staged: NormalisedAbsolutePath.refine((p) => STAGED_RESTORE.test(p), {
			message: "not a staged restore",
		}),
		/** `/var/lib/neo/restored`: the replaced data is kept below it. */
		restoredRoot: NormalisedAbsolutePath,
		meta: NeoSelfStagedMeta,
	}),
]);
export type NeoRestoreParams = z.infer<typeof NeoRestoreParams>;

export interface NeoRestoreOptions {
	/**
	 * How long the job, after the helper has started the swap, waits for the swap's result file. It is shorter than the swap's pause
	 * before it stops neo, so that the job still ends in time when the swap goes ahead.
	 */
	outcomeWaitMs?: number;
	outcomePollMs?: number;
}

const waitFor = (ms: number, signal: AbortSignal): Promise<void> =>
	new Promise((resolve) => {
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		}
		signal.addEventListener("abort", done, { once: true });
	});

export function createNeoRestoreJob(
	getDeps: () => BackupJobDeps,
	options: NeoRestoreOptions = {},
) {
	const outcomeWaitMs = options.outcomeWaitMs ?? 5000;
	const outcomePollMs = options.outcomePollMs ?? 500;
	return defineJob({
		kind: "neo.restore",
		params: NeoRestoreParams,
		steps: (p) =>
			p.target === "in-place"
				? ["Check", "Restore", "Swap"]
				: ["Check", "Restore"],
		target: (p) => p.itemId,
		async run(ctx) {
			const p = ctx.params;
			const deps = getDeps();
			const inPlace = p.target === "in-place";
			const folder = inPlace ? p.staged : p.destDir;
			ctx.step(0, "running");
			ctx.progress(null, "Check");
			const setup = setupOf(ctx, deps, p);
			const probe = await resticRun(setup, ["cat", "config"], {
				readOnlyRepo: true,
				signal: ctx.signal,
			});
			if (probe.code !== 0)
				throw new Error(resticFailure(probe.lines, probe.code));
			const snap = await resticSnapshot(setup, p.snapshotId, {
				signal: ctx.signal,
			});
			if (!snap.tags.includes(itemTag(p.itemId)))
				throw new Error("the backup does not belong to neod");
			ctx.step(0, "done");

			ctx.step(1, "running");
			ctx.progress(null, "Restore");
			await mkdir(folder, { recursive: true, mode: 0o700 });
			try {
				const out = await resticRun(
					setup,
					["restore", p.snapshotId, "--target", "/out"],
					{
						readOnlyRepo: true,
						signal: ctx.signal,
						mounts: [
							{
								source: folder,
								target: "/out",
								readOnly: false,
								type: "bind" as const,
							},
						],
						onLine: (line) => ctx.log(line),
					},
				);
				// whatever restic wrote, root's files become neo's (also after a failure), so that they can be opened and removed
				await ctx.host.docker
					.runOnce({
						image: p.image,
						entrypoint: "sh",
						args: [
							"-c",
							GIVE_TO_NEO_SCRIPT,
							"sh",
							`${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
						],
						mounts: [
							{
								source: folder,
								target: "/out",
								readOnly: false,
								type: "bind" as const,
							},
						],
						network: "none",
						labels: resticLabels(ctx.id),
						onLine: () => {},
					})
					.catch(() => {});
				if (out.code !== 0) throw new Error(resticFailure(out.lines, out.code));
				const conversations = await restoreConversations({
					setup: { ...setup, docker: ctx.host.docker },
					snapshot: snap,
					folder,
					signal: ctx.signal,
					log: (line) => ctx.log(line),
				});
				ctx.step(1, "done");
				if (!inPlace)
					return {
						itemId: p.itemId,
						runId: p.runId,
						snapshotId: p.snapshotId,
						restoredTo: folder,
						keptAside: null,
						preRestoreCopy: null,
						...(conversations ? {} : { note: CONVERSATIONS_NOT_READ }),
					};

				// in place: the staged tree must hold what the swap needs, then root takes over
				ctx.step(2, "running");
				ctx.progress(null, "Swap");
				for (const [what, file] of [
					["a database", "neo-self/database/neo.db"],
					["a vault key", "neo-self/vault-key/secret.key"],
				] as const) {
					const info = await lstat(join(folder, file)).catch(() => null);
					if (!info?.isFile())
						throw new Error(`this backup holds no ${what.slice(2)}`);
				}
				// before a stack is stopped: nobody is signed in to the neod that starts from this database
				const why = signEverybodyOut(
					join(folder, "neo-self/database/neo.db"),
					deps.stack.clock(),
				);
				if (why !== null)
					throw new Error(
						`the database of this backup could not be prepared (${why}); nothing was changed`,
					);
				ctx.log(
					"In the restored database everybody is signed out and all API tokens are ended. Approve each browser again (the power button, or sudo neo device approve with the code the page shows), and connect Claude Code and the iPhone upload again, and add Memory’s computers again. Then look through Memory’s answers: a computer you add again says its own No and “Only facts” again, one that is gone cannot.",
				);
				await writeFile(
					join(folder, "meta.json"),
					`${JSON.stringify(p.meta)}\n`,
					{ mode: 0o600 },
				);
				// the swap replaces the folders of the stacks: those that run are stopped first, and the neo that starts after the swap
				// starts them again (`stacks.ts`)
				await mkdir(p.restoredRoot, { recursive: true, mode: 0o700 });
				// what the swap can refuse is looked at now, before a single stack is stopped: a restore that cannot go ahead must not
				// leave Jellyfin and the others down
				try {
					await preflightSwap(p.stagingId, {
						paths: {
							stagingRoot: dirname(dirname(p.staged)),
							restoredRoot: p.restoredRoot,
						},
						neoUid: process.getuid?.() ?? 0,
						rootUid: 0,
					});
				} catch (error) {
					if (error instanceof SwapRefused)
						throw new Error(
							`The restore was refused; nothing was changed (${error.message})`,
						);
					throw error;
				}
				const stoppedStacks = await stopStacksForSwap(
					await runningStacks(deps.stack, ctx.host.docker),
					{
						deps: deps.stack,
						docker: ctx.host.docker,
						restoredRoot: p.restoredRoot,
						now: deps.stack.clock(),
						log: (line) => ctx.log(line),
					},
				);
				try {
					await ctx.host.helper.call("neo.self.restore", {
						stagingId: p.stagingId,
					});
				} catch (error) {
					// the swap did not start: nothing changed, so the stacks run again
					await stoppedStacks.startAgain();
					throw error;
				}
				// The swap runs outside this job and stops neo (and this job with it) only after its pause, which is longer than this
				// wait, so that a job that was not refused still ends and is seen to succeed. A result file that appears within the wait
				// means the unit refused before it stopped neo: nothing was replaced, so the stacks run again and the restore failed. A
				// refusal that comes later (neo could not be stopped) is read by the running neo (`index.ts`), which does the same.
				const until = Date.now() + outcomeWaitMs;
				while (Date.now() < until && !ctx.signal.aborted) {
					const found = await peekSwapResult(p.restoredRoot);
					// the result of this swap (a leftover of an earlier one has another staging id)
					const seen = found?.stagingId === p.stagingId ? found : null;
					if (seen && !(seen.ok && seen.healthy)) {
						await rm(join(p.restoredRoot, NEO_SELF_RESULT_FILE), {
							force: true,
						});
						await stoppedStacks.startAgain();
						throw new Error(seen.message);
					}
					if (seen) break; // it went through and this process lives on: the neo that reports it is this one
					await waitFor(outcomePollMs, ctx.signal);
				}
				ctx.step(2, "done");
				return {
					itemId: p.itemId,
					runId: p.runId,
					snapshotId: p.snapshotId,
					restoredTo: null,
					keptAside: join(p.restoredRoot, `${BEFORE_PREFIX}${p.stagingId}`),
					preRestoreCopy: p.meta.preRestoreCopy,
					note: `neod restarts with the restored data; everybody is signed out and all API tokens are ended: connect Claude Code and the iPhone upload again, and add Memory’s computers again, then look through Memory’s answers${conversations ? "" : `. ${CONVERSATIONS_NOT_READ}`}`,
				};
			} catch (error) {
				// nothing was swapped in: the staged copy of an in-place restore is of no use (a copy for the owner stays, as far as it got)
				if (inPlace)
					await rm(folder, { recursive: true, force: true }).catch(() => {});
				throw error;
			}
		},
	});
}

export const neoRestoreJob = createNeoRestoreJob(() => envBackupJobDeps());
