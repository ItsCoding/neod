import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BoxId,
	DeployTrigger,
	NormalisedAbsolutePath,
	RiskCode,
	StackId,
	StackName,
} from "@neo/shared";
import { z } from "zod";
import { messageOf } from "../../message-of.js";
import {
	applyStack,
	DEPLOY_STEPS,
	VALIDATE,
	VERIFY,
} from "../../stacks/apply.js";
import { recoverApplyState } from "../../stacks/apply-journal.js";
import { boxOf } from "../../stacks/boxes.js";
import { readTextOrNull, writeFileAtomic } from "../../stacks/compose-file.js";
import { takeOver } from "../../stacks/data/placing.js";
import { StackDataStore } from "../../stacks/data/store.js";
import { type EnvHost, StackEnv } from "../../stacks/env.js";
import { StackFiles } from "../../stacks/files-snapshot.js";
import { HandOverOpen, handOver, thisMachine } from "../../stacks/hand-over.js";
import { envJobDeps, type StackJobDeps } from "../../stacks/job-deps.js";
import { stackLayout } from "../../stacks/layout.js";
import { type PlanBox, planDeploy } from "../../stacks/plan.js";
import {
	borrowedBy,
	keepRollback,
	undoRollback,
	withNotBack,
} from "../../stacks/rollback-files.js";
import { settleDeploy } from "../../stacks/settle.js";
import { StackStore } from "../../stacks/store.js";
import { ValueRedactor } from "../redact.js";
import { defineJob } from "../service.js";

export { whyItFailed } from "../../stacks/apply.js";

export const StackDeployParams = z.object({
	stack: StackName,
	stackId: StackId,
	rev: z.number().int().positive(),
	trigger: DeployTrigger,
	/** For a rollback: the revision whose files and images are deployed again. */
	fromRev: z.number().int().nonnegative().optional(),
	acknowledge: z.array(RiskCode).max(20),
	/** Trigger `approval`: the token of the waiting approval the owner looked at (commit, compose text, flags). */
	approvalToken: z.string().max(100).optional(),
	/** Trigger `create` with the wizard's ticks: the flags that were shown with them (`CreateStackInput.review`). */
	reviewed: z.array(z.string()).max(500).optional(),
	/** Trigger `manual`: the flags the dialog showed as new (`DeployInput.shown`). */
	shown: z.array(z.string()).max(500).optional(),
	/** Judge the flags like a webhook deploy (anything new waits for the owner), whatever the trigger. */
	gateDetails: z.boolean().optional(),
	/** `down` first: the LAN access or a subnet changed, and Compose does not change a network in place. */
	recreateNetworks: z.boolean(),
	sourceKind: z.enum(["inline", "directory", "git"]),
	projectDir: NormalisedAbsolutePath,
	/** The unit may write the project folder: it is neo's own (inline, git), or a hook may need it. */
	writeProject: z.boolean(),
	/** The shares of the NAS pool as the server sees them (the job judges `/mnt/neo/...` binds with them). */
	nasMounts: z
		.array(
			z.object({
				name: z.string().max(100),
				path: NormalisedAbsolutePath,
				mounted: z.boolean(),
				/** NG: absent (a job queued by an older server) means read-write, so the share root stays refused. */
				readOnly: z.boolean().optional(),
			}),
		)
		.max(200),
	/**
	 * The look at every path of the stack in the login user's home folder, made by the server through the file helper (the job
	 * unit is shut out of /home). A home path with no verdict here is refused. Absent: no home folder is known.
	 */
	home: z
		.object({
			folder: NormalisedAbsolutePath,
			verdicts: z
				.record(
					z.string().max(4096),
					z.object({
						problem: z.string().max(500).nullable(),
						exists: z.boolean(),
					}),
				)
				.refine((all) => Object.keys(all).length <= 500, "too many paths"),
		})
		.optional(),
	/**
	 * The file helper did not answer when the server looked for the home folder: nobody can say where it is, so the job
	 * refuses every path of the stack in /home (fail closed). Absent with no `home`: the host has no home folder.
	 */
	homeDown: z.boolean().optional(),
	/** The stack is on another box: this job plans it and hands it over to a unit there. */
	box: z
		.object({
			id: BoxId,
			name: z.string().max(100),
			address: z.string().max(255),
			thisName: z.string().max(255),
		})
		.optional(),
});
export type StackDeployParams = z.infer<typeof StackDeployParams>;

const MAX_NOTE = 500;
/** A full git commit id (SHA-1 or SHA-256). */
const COMMIT_ID = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

/**
 * The deploy of one revision, in the job process: plan (source, validation with policy and risk, secrets, override), then
 * apply (files, pull, start, verify), then the revision is settled. Every line goes through a redactor that has learned
 * the stack's secret values; secrets reach Compose only through `secrets.env` (0600) and never through argv, params or the
 * revision. The revision row is settled here, so a neo that restarts while the unit runs loses nothing; the server settles
 * it only when this process died first.
 */
export function createStackDeployJob(getDeps: () => StackJobDeps) {
	return defineJob({
		kind: "stack.deploy",
		params: StackDeployParams,
		steps: () => [...DEPLOY_STEPS],
		target: (p) => p.stack,
		readWritePaths: (p) => (p.writeProject ? [p.projectDir] : []),
		boxes: (p) => (p.box ? [p.box.id] : []),
		async run(ctx) {
			const deps = getDeps();
			const p = ctx.params;
			const store = new StackStore(deps.db);
			const files =
				deps.files ??
				new StackFiles({ stateRoot: deps.roots.state, clock: deps.clock });
			const row = store.byId(p.stackId);
			if (!row || row.name !== p.stack)
				throw new Error("the stack does not exist any more");
			const revision = store.revision(row.id, p.rev);
			if (!revision) throw new Error(`revision ${p.rev} does not exist`);
			const layout = stackLayout(deps.roots, row);
			if (boxOf(row) !== (p.box?.id ?? "local"))
				throw new Error("the stack is not on that computer");
			const docker = ctx.host.docker;
			const redactor = new ValueRedactor();
			const log = (line: string) => ctx.log(redactor.apply(line));
			const started = deps.clock();

			const envHost: EnvHost = {
				require: () => row,
				layoutOf: () => layout,
				variables: async () => [],
				changed: () => {},
			};
			const env = new StackEnv(
				deps.db,
				store,
				deps.secrets,
				envHost,
				deps.clock,
			);
			// From the first line on: the stored log is read for as long as the stack lives, so no value may get in before the
			// files are written.
			redactor.learn(env.secretValues(row));
			const tmpBase = deps.tmpDir ?? tmpdir();
			mkdirSync(tmpBase, { recursive: true, mode: 0o700 });
			const work = mkdtempSync(join(tmpBase, "neo-deploy-"));
			// the step a failure is on
			let step = 0;
			const sink = {
				step(index: number, state: "running" | "done" | "failed") {
					if (state === "running") step = index;
					ctx.step(index, state);
				},
				progress: (percent: number | null, message: string) =>
					ctx.progress(percent, message),
			};
			// G1-6 C-5: a git stack is checked out in its project folder, where the running containers' binds point, before
			// the gate has judged the commit. A deploy that stops before its model became the deployed one (approval,
			// INVALID, CONFLICT, a failed pull, hook or `up`) puts the folder back to the deployed commit, so a later start
			// of the old containers never mounts what nobody approved. After the renames the new model is what runs
			// (note 14), and its commit stays.
			// G1-7 I-15: "the deployed commit" is the commit the running containers were made from (`running.commit`,
			// written at the renames and after a failed `up` that recreated containers); the deployed revision's commit
			// only for a stack deployed before that file existed.
			// G1-8 m-28: a `running.next.commit` left by a crash at the renames counts once the new model was renamed in.
			// Final review m-32: only a full commit id is promoted; an empty or torn file (a crash while it was written) is dropped and
			// the commit on record stays.
			// I4: a deploy that was cut off after its marker is finished first (the new set as a whole); one that was cut off before
			// it left the old set. This also settles the files of a version of neod from before the marker, and drops the views of an
			// earlier deploy that never became the deployed one.
			// This must stay before `planDeploy`: plan writes `frozen.next.json` and `frozen.next.env` at once, and a deploy that
			// then fails (Validate, CONFLICT, Pull) would leave them beside the `override.next.yaml` of the cut-off job and its
			// marker, and the next start would promote that mix. A marker from a newer neod fails the job here, before any file
			// is touched (the server settles the revision as failed).
			// (nothing of a stack on another box is in this server's folders: its box does this)
			const borrowed = {
				files,
				id: row.id,
				name: row.name,
				layout,
				docker,
				log,
			};
			if (!p.box) {
				recoverApplyState(layout, { deploy: true, log });
				// a rollback that was cut off before its containers were made
				if (borrowedBy(layout) !== null) await undoRollback(borrowed);
			}
			const recorded = readTextOrNull(layout.runningCommit)?.trim() ?? "";
			let putBackTo: string | null =
				row.source.kind !== "git"
					? null
					: COMMIT_ID.test(recorded)
						? recorded
						: row.deployedRev !== null
							? (store.revision(row.id, row.deployedRev)?.commit ?? null)
							: null;
			let swapped = false;
			const putBack = async (): Promise<string | null> => {
				if (swapped) return null;
				// I-8: the files a rollback restored in an inline stack's folder
				if (row.source.kind === "inline" && !p.box)
					return undoRollback(borrowed);
				if (row.source.kind !== "git" || !deps.gitRestore) return null;
				try {
					await deps.gitRestore(row, { log }, putBackTo);
					return null;
				} catch (error) {
					const message = `the project folder could not be put back: ${messageOf(error)}`;
					log(message);
					return message;
				}
			};
			const ref = { stackId: row.id, rev: p.rev };

			// The plan of a stack on another box reads its files in a folder of this job; nothing of it stays on this server.
			let planLayout = layout;
			let box: PlanBox | undefined;
			try {
				if (p.box) {
					const roots = {
						projects: join(work, "projects"),
						state: join(work, "state"),
					};
					planLayout = stackLayout(roots, row);
					mkdirSync(planLayout.projectDir, { recursive: true, mode: 0o700 });
					mkdirSync(planLayout.neoDir, { recursive: true, mode: 0o700 });
					const stacks = ctx.host.dockers.stacksOf(p.box.id);
					box = {
						...p.box,
						layout,
						docker: ctx.host.dockers.on(p.box.id),
						check: (name) => stacks.check(name),
						createdBy: thisMachine(),
					};
				}
				const planned = await planDeploy({
					...sink,
					jobId: ctx.id,
					params: p,
					deps,
					store,
					row,
					revision,
					layout: planLayout,
					...(box ? { box } : {}),
					docker,
					helper: ctx.host.helper,
					signal: ctx.signal,
					log,
					redactor,
					env,
					files,
					work,
					guard: { putBackTo: () => putBackTo, putBack },
				});
				if (planned.kind === "approval") {
					settleDeploy(deps.db, ref, { needsApproval: planned }, deps.clock());
					ctx.step(VALIDATE, "done");
					ctx.progress(100, "Waiting for your approval");
					return {
						rev: p.rev,
						result: "needs-approval",
						// the steps after Validate never ran: the job service must not mark them done
						stoppedEarly: true,
						risks: planned.risks,
						riskKeys: planned.riskKeys,
						note: planned.note,
					};
				}
				if (p.box) {
					await handOver({
						db: deps.db,
						jobId: ctx.id,
						revision: { ...ref, plan: planned.summary },
						input: planned.input,
						stacks: ctx.host.dockers.stacksOf(p.box.id),
						signal: ctx.signal,
						clock: deps.clock,
					});
					ctx.progress(null, `Running on ${p.box.name}`);
					// the server follows the box's unit and settles the revision
					return { rev: p.rev, result: "handed-over" };
				}
				// the file and its risks are on the revision before the containers are touched: whoever asks which ports the
				// stack answers on sees them while the deploy runs, and after it failed
				store.updateRevision(row.id, p.rev, {
					overrideText: planned.summary.overrideText,
					riskKeys: planned.summary.riskKeys,
				});
				const data = new StackDataStore(deps.db);
				const result = await applyStack(planned.input, {
					...sink,
					docker,
					layout,
					log,
					signal: ctx.signal,
					clock: deps.clock,
					started,
					files,
					dataNotHere: (volume) => data.volumeNotHere(volume),
					...(deps.filesMaxBytes === undefined
						? {}
						: { filesMaxBytes: deps.filesMaxBytes }),
					// the revision keeps the saved files at once: a deploy that fails after the snapshot, or is cut off, still has them
					record: (saved) => store.updateRevision(row.id, p.rev, saved),
					running: {
						record(id) {
							if (row.source.kind !== "git" || !id) return;
							writeFileAtomic(layout.runningCommit, `${id}\n`, { mode: 0o600 });
							putBackTo = id;
						},
						swapped() {
							swapped = true;
							keepRollback(layout);
						},
					},
				});
				takeOver(
					data,
					row,
					planned.input.frozen,
					(id) => store.byId(id) !== null,
					log,
				);
				settleDeploy(
					deps.db,
					ref,
					{ result, plan: planned.summary },
					deps.clock(),
				);
				ctx.step(VERIFY, "done");
				return {
					rev: p.rev,
					result: "succeeded",
					images: result.images,
					risks: planned.summary.risks,
					riskKeys: planned.summary.riskKeys,
					overrideText: planned.summary.overrideText,
					durationMs: result.durationMs,
					...(result.note ? { note: result.note } : {}),
					...(planned.summary.commit ? { commit: planned.summary.commit } : {}),
					...(result.filesCommit
						? {
								filesCommit: result.filesCommit,
								filesChanged: result.filesChanged,
							}
						: result.filesNote
							? { filesNote: result.filesNote }
							: {}),
				};
			} catch (error) {
				// Handed over, or maybe: only the box knows what became of it, and the server asks it.
				if (error instanceof HandOverOpen) {
					log(redactor.apply(error.message));
					return { rev: p.rev, result: "handed-over" };
				}
				ctx.step(step, "failed");
				const notBack = await putBack();
				const message = withNotBack(
					redactor.apply(messageOf(error)),
					notBack && redactor.apply(notBack),
					MAX_NOTE,
				);
				settleDeploy(
					deps.db,
					ref,
					{ failed: message, cancelled: ctx.signal.aborted },
					deps.clock(),
				);
				throw new Error(message);
			} finally {
				rmSync(work, { recursive: true, force: true });
			}
		},
	});
}

export const stackDeployJob = createStackDeployJob(() => envJobDeps());
