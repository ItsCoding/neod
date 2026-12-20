import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type ComposeProject, withProjectEnv } from "@neo/host";
import { NormalisedAbsolutePath, StackId, StackName } from "@neo/shared";
import { z } from "zod";
import { isInside } from "../../stacks/layout.js";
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
		const docker = ctx.host.docker;
		ctx.step(0, "running");
		const override = join(p.neoDir, "override.yaml");
		const project: ComposeProject = {
			name: p.stack,
			directory: p.composeDir ?? p.projectDir,
			files: [p.composeFile, override].filter((f) => existsSync(f)),
			envFiles: withProjectEnv(
				p.composeDir ?? p.projectDir,
				[join(p.neoDir, "stack.env"), join(p.neoDir, "secrets.env")].filter(
					(f) => existsSync(f),
				),
				existsSync,
			),
		};
		let down = false;
		if (existsSync(p.composeFile)) {
			try {
				ctx.progress(null, "docker compose down");
				await docker.compose.down(project, {
					volumes: p.removeVolumes,
					onLine: (line) => ctx.log(line),
					signal: ctx.signal,
				});
				down = true;
			} catch (error) {
				if (ctx.signal.aborted) throw error;
				ctx.log(
					`compose down failed (${error instanceof Error ? error.message : "error"}); removing the containers one by one`,
				);
			}
		}
		if (!down) {
			for (const c of await docker.containers({
				project: p.stack,
				all: true,
			})) {
				ctx.log(`removing ${c.name}`);
				await docker.containerAction(c.id, "remove");
			}
		}
		ctx.step(0, "done");
		if (p.removeProjectDir) {
			ctx.step(1, "running");
			ctx.progress(null, "Removing the project folder");
			// A directory source's folder is the owner's, except the one neo's own folder name points at (a stack detached from git).
			if (
				(p.sourceKind === "directory" &&
					p.projectDir !== join(p.projectsRoot, p.stack)) ||
				p.projectDir === p.projectsRoot ||
				!isInside(p.projectsRoot, p.projectDir)
			)
				throw new Error(
					"refusing to remove a folder that is not a stack's own",
				);
			await rm(p.projectDir, { recursive: true, force: true });
			ctx.step(1, "done");
		}
		return { stack: p.stack };
	},
});
