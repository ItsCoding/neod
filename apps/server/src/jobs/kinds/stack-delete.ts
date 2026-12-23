import { NormalisedAbsolutePath, StackId, StackName } from "@neo/shared";
import { z } from "zod";
import { applyStack } from "../../stacks/apply.js";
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
});
export type StackDeleteParams = z.infer<typeof StackDeleteParams>;

/**
 * Takes a stack down (`compose down --remove-orphans`, volumes only when asked), then removes the project folder when
 * asked, and never for a directory source (the owner's files). The rows go in the server when this job has succeeded.
 * When compose cannot read the project any more, the containers of the project label are removed one by one instead.
 */
export const stackDeleteJob = defineJob({
	kind: "stack.delete",
	params: StackDeleteParams,
	steps: (p) =>
		p.removeProjectDir
			? ["Take the stack down", "Remove the project folder"]
			: ["Take the stack down"],
	target: (p) => p.stack,
	// Removing the folder needs write access to the folder it is in.
	readWritePaths: (p) => (p.removeProjectDir ? [p.projectsRoot] : []),
	async run(ctx) {
		const p = ctx.params;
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
