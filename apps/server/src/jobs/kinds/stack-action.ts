import { existsSync } from "node:fs";
import { ServiceName, StackId, StackName } from "@neo/shared";
import { z } from "zod";
import { recoverApplyState } from "../../stacks/apply-journal.js";
import { StackEnv } from "../../stacks/env.js";
import { envJobDeps, type StackJobDeps } from "../../stacks/job-deps.js";
import { composeProjectOf, stackLayout } from "../../stacks/layout.js";
import { StackStore } from "../../stacks/store.js";
import { ValueRedactor } from "../redact.js";
import { defineJob } from "../service.js";
import { unpausePaused } from "./unpause.js";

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
});
export type StackActionParams = z.infer<typeof StackActionParams>;

const LABEL = {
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
 * secret: Compose reads `secrets.env` itself.
 */
export function createStackActionJob(getDeps: () => StackJobDeps) {
	return defineJob({
		kind: "stack.action",
		params: StackActionParams,
		steps: (p) => [LABEL[p.action]],
		target: (p) => p.stack,
		async run(ctx) {
			const p = ctx.params;
			const deps = getDeps();
			const store = new StackStore(deps.db);
			const row = store.byId(p.stackId);
			if (!row || row.name !== p.stack)
				throw new Error("the stack does not exist any more");
			// The log is kept: what Compose prints (an error that quotes the environment) never keeps a secret's value.
			const redactor = new ValueRedactor();
			redactor.learn(
				new StackEnv(
					deps.db,
					store,
					deps.secrets,
					{
						require: () => row,
						layoutOf: () => stackLayout(deps.roots, row),
						variables: async () => [],
						changed: () => {},
					},
					deps.clock,
				).secretValues(row),
			);
			const log = (line: string) => ctx.log(redactor.apply(line));
			const layout = stackLayout(deps.roots, row);
			// I4: a deploy that was cut off after its marker is finished before this action reads the set.
			recoverApplyState(layout, { deploy: false });
			if (!existsSync(layout.override))
				throw new Error("the stack has not been deployed yet");
			const project = composeProjectOf(row.name, layout);
			const compose = ctx.host.docker.compose;
			const services = p.service ? [p.service] : undefined;
			ctx.step(0, "running");
			ctx.progress(null, LABEL[p.action]);
			log(compose.commandLine(project, p.action));
			try {
				// a stack that sleeps paused: Compose starts nothing that is frozen, and a frozen process cannot stop cleanly
				if (p.action !== "pause" && p.action !== "unpause")
					await unpausePaused(compose, project, log);
				if (p.action === "down") {
					await compose.down(project, {
						volumes: false,
						onLine: log,
						signal: ctx.signal,
					});
				} else if (p.action === "up") {
					await compose.up(project, {
						pull: "never",
						build: false,
						wait: true,
						waitTimeoutS: 300,
						...(services ? { services } : {}),
						onLine: log,
						signal: ctx.signal,
					});
				} else {
					await compose.action(project, p.action, {
						...(services ? { services } : {}),
						onLine: log,
					});
				}
			} catch (error) {
				// The message is stored in the job row and shown in the Deployments tab: no secret value in it.
				const text = error instanceof Error ? error.message : String(error);
				throw new Error(redactor.apply(text).slice(0, 500));
			}
			ctx.step(0, "done");
			return { stack: p.stack, action: p.action };
		},
	});
}

export const stackActionJob = createStackActionJob(() => envJobDeps());
