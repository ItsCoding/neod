import {
	BoxId,
	NormalisedAbsolutePath,
	StackId,
	StackName,
	StackRemoveWire,
} from "@neo/shared";
import { z } from "zod";
import { applyStack } from "../../stacks/apply.js";
import { REMOVE_STEPS } from "../../stacks/box-remove.js";
import { boxOf } from "../../stacks/boxes.js";
import { HandOverOpen, handOver } from "../../stacks/hand-over.js";
import { envJobDeps, type StackJobDeps } from "../../stacks/job-deps.js";
import { StackStore } from "../../stacks/store.js";
import { defineJob } from "../service.js";

export const StackDeleteParams = z.object({
	stack: StackName,
	stackId: StackId,
	sourceKind: z.enum(["inline", "directory", "git"]),
	projectDir: NormalisedAbsolutePath,
	/** Compose's project directory (the compose file's folder of a git stack); jobs queued before it existed use `projectDir`. */
	composeDir: NormalisedAbsolutePath.optional(),
	composeFile: NormalisedAbsolutePath,
	neoDir: NormalisedAbsolutePath,
	/** The folder inline and git projects live in: the project folder is only removed from below it. */
	projectsRoot: NormalisedAbsolutePath,
	removeVolumes: z.boolean(),
	removeProjectDir: z.boolean(),
	/** The stack is on another box: this job only hands the removal over to a unit there. */
	box: z.object({ id: BoxId, name: z.string().max(100) }).optional(),
	/** The stack's box was removed: nothing is done anywhere; the server drops its rows when the job has succeeded. */
	forgetOnly: z.boolean().optional(),
});
export type StackDeleteParams = z.infer<typeof StackDeleteParams>;

/**
 * Takes a stack down (`compose down --remove-orphans`, volumes only when asked), then removes the project folder when
 * asked, and never for a directory source (the owner's files). The rows go in the server when this job has succeeded.
 * When compose cannot read the project any more, the containers of the project label are removed one by one instead.
 *
 * A stack on another box is removed by a unit there (`stacks/box-remove.ts`); the server follows it, and the job
 * succeeds only when the box says that it is done.
 */
export function createStackDeleteJob(getDeps: () => StackJobDeps) {
	return defineJob({
		kind: "stack.delete",
		params: StackDeleteParams,
		steps: (p) =>
			p.forgetOnly
				? ["Forget the app"]
				: p.box
					? REMOVE_STEPS
					: p.removeProjectDir
						? ["Take the stack down", "Remove the project folder"]
						: ["Take the stack down"],
		target: (p) => p.stack,
		boxes: (p) => (p.box ? [p.box.id] : []),
		// Removing the folder needs write access to the folder it is in.
		readWritePaths: (p) =>
			p.removeProjectDir && !p.box && !p.forgetOnly ? [p.projectsRoot] : [],
		async run(ctx) {
			const p = ctx.params;
			if (p.forgetOnly) {
				const said =
					"The computer it ran on was removed: only what neod kept of the app is deleted here";
				ctx.step(0, "running");
				ctx.log(`${said}. Its containers, folder and volumes stay there.`);
				ctx.progress(100, said);
				ctx.step(0, "done");
				return { stack: p.stack };
			}
			if (p.box) {
				const deps = getDeps();
				const row = new StackStore(deps.db).byId(p.stackId);
				if (!row || row.name !== p.stack || boxOf(row) !== p.box.id)
					throw new Error("the stack does not exist any more");
				try {
					await handOver({
						db: deps.db,
						jobId: ctx.id,
						input: StackRemoveWire.parse({
							v: 1,
							jobId: ctx.id,
							stackId: row.id,
							name: row.name,
							action: "remove",
							removeVolumes: p.removeVolumes,
							removeProjectDir: p.removeProjectDir,
						}),
						stacks: ctx.host.dockers.stacksOf(p.box.id),
						signal: ctx.signal,
						clock: deps.clock,
					});
					ctx.progress(null, `Running on ${p.box.name}`);
				} catch (error) {
					// handed over, or maybe: the server asks the box what became of it
					if (!(error instanceof HandOverOpen)) throw error;
					ctx.log(error.message);
				}
				return { stack: p.stack };
			}
			await applyStack(
				{
					v: 1,
					jobId: ctx.id,
					stackId: p.stackId,
					name: p.stack,
					action: "remove",
					revision: null,
					sourceKind: p.sourceKind,
					commit: null,
					env: { plain: {}, secret: {} },
					frozen: { services: {} },
					frozenEnv: "",
					override: "",
					hooks: { pre: "", post: "" },
					recreateNetworks: false,
					registryAuth: [],
					snapshot: null,
					proxyIps: {},
					remove: {
						composeDir: p.composeDir ?? p.projectDir,
						composeFile: p.composeFile,
						projectDir: p.projectDir,
						neoDir: p.neoDir,
						projectsRoot: p.projectsRoot,
						removeVolumes: p.removeVolumes,
						removeProjectDir: p.removeProjectDir,
					},
					service: null,
				},
				{
					docker: ctx.host.docker,
					log: ctx.log,
					signal: ctx.signal,
					clock: Date.now,
					started: Date.now(),
					step: (index, state) => ctx.step(index, state),
					progress: (percent, message) => ctx.progress(percent, message),
				},
			);
			return { stack: p.stack };
		},
	});
}

export const stackDeleteJob = createStackDeleteJob(() => envJobDeps());
