import { existsSync } from "node:fs";
import {
	BoxId,
	ServiceName,
	StackActionWire,
	StackId,
	StackName,
} from "@neo/shared";
import { z } from "zod";
import { applyStack } from "../../stacks/apply.js";
import { recoverApplyState } from "../../stacks/apply-journal.js";
import { boxOf } from "../../stacks/boxes.js";
import { StackEnv } from "../../stacks/env.js";
import { HandOverOpen, handOver } from "../../stacks/hand-over.js";
import { envJobDeps, type StackJobDeps } from "../../stacks/job-deps.js";
import { stackLayout } from "../../stacks/layout.js";
import { StackStore } from "../../stacks/store.js";
import { defineJob } from "../service.js";

export const StackActionParams = z.object({
	stack: StackName,
	stackId: StackId,
	// pause and unpause are Sleep when idle's; the owner's actions are the other five (`StackActionInput`)
	action: z.enum([
		"up",
		"down",
		"restart",
		"stop",
		"start",
		"pause",
		"unpause",
	]),
	service: ServiceName.optional(),
	/** With `up` on this server: see `StackApplyInput.recreate`. Only neod itself asks for it. */
	recreate: z.enum(["started", "stopped"]).optional(),
	// set for a stack on another box: this job only hands the action over to a unit there
	box: z.object({ id: BoxId, name: z.string().max(100) }).optional(),
});
export type StackActionParams = z.infer<typeof StackActionParams>;

export const ACTION_LABEL = {
	up: "Start the stack",
	down: "Take the stack down",
	restart: "Restart",
	stop: "Stop",
	start: "Start",
	pause: "Pause",
	unpause: "Unpause",
} as const;

/**
 * `up`, `down`, `restart`, `stop` or `start` of a stack that was deployed before (the files of the last deploy are
 * still in its state folder). `down` removes the containers and the networks, never the volumes. Nothing here reads a
 * secret into a file: Compose reads `secrets.env` itself; the values are only learned by the redactor of the log.
 */
export function createStackActionJob(getDeps: () => StackJobDeps) {
	return defineJob({
		kind: "stack.action",
		params: StackActionParams,
		steps: (p) => [ACTION_LABEL[p.action]],
		target: (p) => p.stack,
		boxes: (p) => (p.box ? [p.box.id] : []),
		async run(ctx) {
			const p = ctx.params;
			const deps = getDeps();
			const store = new StackStore(deps.db);
			const row = store.byId(p.stackId);
			if (!row || row.name !== p.stack)
				throw new Error("the stack does not exist any more");
			if (boxOf(row) !== (p.box?.id ?? "local"))
				throw new Error("the stack is not on that computer");
			if (p.box) {
				try {
					await handOver({
						db: deps.db,
						jobId: ctx.id,
						input: StackActionWire.parse({
							v: 1,
							jobId: ctx.id,
							stackId: row.id,
							name: row.name,
							action: p.action,
							service: p.service ?? null,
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
				return { stack: p.stack, action: p.action };
			}
			const layout = stackLayout(deps.roots, row);
			// The log is kept: what Compose prints (an error that quotes the environment) never keeps a secret's value.
			const secret = new StackEnv(
				deps.db,
				store,
				deps.secrets,
				{
					require: () => row,
					layoutOf: () => layout,
					variables: async () => [],
					changed: () => {},
				},
				deps.clock,
			).secretMap(row);
			// I4: a deploy that was cut off after its marker is finished before this action reads the set.
			recoverApplyState(layout, { deploy: false, log: ctx.log });
			if (!existsSync(layout.override))
				throw new Error("the stack has not been deployed yet");
			ctx.step(0, "running");
			ctx.progress(null, ACTION_LABEL[p.action]);
			await applyStack(
				{
					v: 1,
					jobId: ctx.id,
					stackId: row.id,
					name: row.name,
					action: p.action,
					revision: null,
					sourceKind: row.source.kind,
					commit: null,
					env: { plain: {}, secret },
					frozen: { services: {} },
					frozenEnv: "",
					override: "",
					hooks: { pre: "", post: "" },
					recreateNetworks: false,
					registryAuth: [],
					snapshot: null,
					proxyIps: {},
					remove: null,
					service: p.service ?? null,
					...(p.recreate ? { recreate: p.recreate } : {}),
				},
				{
					docker: ctx.host.docker,
					layout,
					log: ctx.log,
					signal: ctx.signal,
					clock: deps.clock,
					started: deps.clock(),
					step: (index, state) => ctx.step(index, state),
					progress: (percent, message) => ctx.progress(percent, message),
				},
			);
			ctx.step(0, "done");
			return { stack: p.stack, action: p.action };
		},
	});
}

export const stackActionJob = createStackActionJob(() => envJobDeps());
