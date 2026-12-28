import { ImageProjectName, localImageRef } from "@neo/shared";
import { z } from "zod";
import { redact } from "../../jobs/redact.js";
import {
	ToolFailure,
	type ToolModule,
	type ToolRegistry,
	type ToolResult,
} from "../registry.js";
import type { ViewFacts } from "../views/index.js";
import { type TableRow, tabled, tableRow } from "../views/list.js";
import { failureOf } from "./docker.js";

// The Assistant's image project tools (spec 3.8; docs/assistant-runbook.md, "Stack and image-project files"). An image project is a
// folder with a Dockerfile that neo builds into `local/<name>` images; its files are changed with the `files_*` tools (scope
// `{ imageProject: <name> }`). Like every tool they go through the owner's session (`ctx.caller`), so the routers' guards and audit
// rows stay in force. No tool takes build arguments: they are plain values in neo's records and the Assistant must not be the one to
// put a secret there, and no answer shows them.

/** A call is a `safe` change (owner decision 6): it asks in Ask and runs in Normal and Auto, like the Assistant's stack edit. */
const SAFE = "safe" as const;

const scope = (name: string) => `{ "imageProject": "${name}" }`;
const plural = (count: number, one: string, many = `${one}s`) =>
	`${count} ${count === 1 ? one : many}`;

/** What a failed router call becomes (see `failureOf` in docker.ts): an expected refusal is a `ToolFailure` with the router's own sentence. */
async function respond(body: () => Promise<string>): Promise<ToolResult> {
	try {
		return { text: redact(await body()) };
	} catch (error) {
		if (error instanceof ToolFailure) throw error;
		throw failureOf(error, redact);
	}
}

export const imageTools: ToolModule = (registry: ToolRegistry) => {
	registry.registerTool({
		name: "image_projects_list",
		shows: "list",
		description:
			"List the image projects: folders with a Dockerfile that neod builds into `local/<name>` images. Shows each one's Dockerfile path, the build `:latest` points to, the base image (and whether a newer one is known), and the stacks that run an older build. Change their files with the files_* tools and the scope shown here.",
		risk: "read",
		input: z.object({}),
		execute: (_input, ctx) =>
			tabled((hand) =>
				respond(async () =>
					listText(await ctx.caller.imageProjects.list(), hand),
				),
			),
	});
	registry.registerTool({
		name: "image_project_create",
		shows: "pairs",
		description:
			"Create an image project `name`, which becomes the image `local/<name>`. It starts with a one-line Dockerfile; edit it with files_edit or files_write (scope `{ imageProject: <name> }`), then build it with image_build.",
		risk: SAFE,
		input: z.object({ name: ImageProjectName }),
		execute: (input, ctx) =>
			respond(async () => {
				const created = await ctx.caller.imageProjects.create({
					name: input.name,
				});
				return `Created the image project ${created.name}. It has a starter Dockerfile (${created.dockerfile}). Change its files with files_edit or files_write (scope ${scope(created.name)}), then build it with image_build.`;
			}),
	});
	registry.registerTool({
		name: "image_build",
		shows: "job",
		description:
			"Build the image project `name` into `local/<name>:latest` (and a tag of its own for this build). Starts a job and returns at once; follow the build log with job_get. One build runs at a time, the others wait. Stacks that use `local/<name>:latest` pick the new image up when they are deployed again (stack_deploy).",
		risk: SAFE,
		input: z.object({ name: ImageProjectName }),
		execute: async (input, ctx) => {
			let job: ViewFacts["job"];
			const result = await respond(async () => {
				const started = await ctx.caller.imageProjects.build({
					name: input.name,
				});
				job = started.jobId
					? { state: "running", id: started.jobId }
					: {
							state: "waiting",
							said: ["It starts when the build before it is done."],
						};
				const tag = localImageRef(input.name, "latest");
				return started.jobId
					? `Build #${started.number} of ${input.name} is ${started.state} (job ${started.jobId}). Follow it with job_get ${started.jobId}. When it succeeds, ${tag} points to it.`
					: `Build #${started.number} of ${input.name} is ${started.state}: it waits for another build to finish, and gets its job then (see image_projects_list or job lists). When it succeeds, ${tag} points to it.`;
			});
			return job ? { ...result, facts: { job } } : result;
		},
	});
	registry.registerTool({
		name: "image_use_build",
		shows: "pairs",
		description:
			'Point `local/<name>:latest` at an earlier successful build `number` of the image project, without building again ("Use as latest"). Stacks pick it up when they are deployed again.',
		risk: SAFE,
		input: z.object({
			name: ImageProjectName,
			number: z.number().int().positive(),
		}),
		execute: (input, ctx) =>
			respond(async () => {
				const view = await ctx.caller.imageProjects.useAsLatest({
					name: input.name,
					number: input.number,
				});
				const stale =
					view.staleStacks.length > 0
						? ` These stacks run another build and pick this one up when they are deployed again (stack_deploy): ${view.staleStacks.join(", ")}.`
						: "";
				return `${localImageRef(input.name, "latest")} now points to build #${input.number}.${stale}`;
			}),
	});
};

/** The text of `image_projects_list` (kept apart so that the tool above reads as the others do). */
export function listText(
	projects: {
		name: string;
		dockerfile: string;
		latest: { number: number } | null;
		baseImage: { ref: string; updateAvailable: boolean } | null;
		staleStacks: string[];
	}[],
	hand: (rows: TableRow[]) => string[],
): string {
	if (projects.length === 0)
		return "No image projects. Create one with image_project_create.";
	return [
		plural(projects.length, "image project"),
		...hand(
			projects.map((p) => {
				const parts = [
					`Dockerfile ${p.dockerfile}`,
					p.latest ? `latest is build #${p.latest.number}` : "no build yet",
					...(p.baseImage
						? [
								`base image ${p.baseImage.ref}${p.baseImage.updateAvailable ? " (a newer image is known)" : ""}`,
							]
						: []),
					...(p.staleStacks.length > 0
						? [`stacks on an older build: ${p.staleStacks.join(", ")}`]
						: []),
				];
				const details = parts.join("; ");
				return tableRow(
					`- ${p.name}: ${details}. Scope ${scope(p.name)}.`,
					p.name,
					details,
				);
			}),
		),
	].join("\n");
}
