import {
	FilesStatus,
	ImageBuild,
	ImageBuildInput,
	ImageProject,
	ImageProjectCreateInput,
	ImageProjectRefInput,
	ImageProjectUpdateInput,
	NeoError,
	UseAsLatestInput,
	WITHHELD,
} from "@neo/shared";
import { z } from "zod";
import { mayReadSecrets } from "../access/enforce.js";
import { refuseWithheld } from "../access/withheld.js";
import type { Context } from "../context.js";
import type { ImageProjectService } from "../docker/image-projects/service.js";
import { authedProcedure, router } from "../trpc.js";
import { auditStack } from "./stacks.js";

// Image projects (docs/stack-files.md, image projects): folders with a Dockerfile that neo builds into `local/<name>`
// images. The gate is `authedProcedure`, like `stacks.deploy` and `stacks.delete`; the files of a project go through the
// Files gate. Build argument values are plain by contract and still never written to the audit.

export function imageProjectsOf(ctx: Context): ImageProjectService {
	const service = ctx.services.imageProjects;
	if (!service) throw new NeoError("UNAVAILABLE", "Docker is not enabled");
	return service;
}

/** A project with the names of its build args and none of their values. */
function withoutArgValues(project: ImageProject): ImageProject {
	const names = Object.keys(project.buildArgs);
	if (names.length === 0) return project;
	return {
		...project,
		withheld: true,
		buildArgs: Object.fromEntries(names.map((name) => [name, WITHHELD])),
	};
}

export const imageProjectsRouter = router({
	list: authedProcedure.output(z.array(ImageProject)).query(async ({ ctx }) => {
		const projects = await imageProjectsOf(ctx).list();
		return mayReadSecrets(ctx, "docker")
			? projects
			: projects.map(withoutArgValues);
	}),

	get: authedProcedure
		.input(ImageProjectRefInput)
		.output(ImageProject)
		.query(async ({ ctx, input }) => {
			const project = await imageProjectsOf(ctx).get(input.name);
			if (!project)
				throw new NeoError(
					"NOT_FOUND",
					`The image project ${input.name} does not exist`,
				);
			return mayReadSecrets(ctx, "docker")
				? project
				: withoutArgValues(project);
		}),

	/** Whether a project of that name exists: a lookup in the store, with no Docker call (the Assistant's file tools ask it on every call). */
	exists: authedProcedure
		.input(ImageProjectRefInput)
		.output(
			z.object({
				exists: z.boolean(),
				folder: z.string().nullable(),
				app: z.boolean(),
			}),
		)
		.query(({ ctx, input }) => {
			const projects = imageProjectsOf(ctx);
			const row = projects.store.byName(input.name);
			return {
				exists: row !== null,
				// null: the default place `<stacks folder>/.images/<name>`; an app made below another folder says where
				folder: row?.folder ?? null,
				// an app is loaded back and its activity is set when a file tool works on its scope (apps.ensureLocal, apps.touch)
				app: row?.appTemplate != null,
			};
		}),

	builds: authedProcedure
		.input(ImageProjectRefInput)
		.output(z.array(ImageBuild))
		.query(({ ctx, input }) => imageProjectsOf(ctx).builds(input.name)),

	/** The project's folder against the files of its newest succeeded build (docs/stack-files.md). `none` before the first build. */
	filesStatus: authedProcedure
		.input(ImageProjectRefInput)
		.output(FilesStatus)
		.query(({ ctx, input }) => imageProjectsOf(ctx).filesStatus(input.name)),

	create: authedProcedure
		.input(ImageProjectCreateInput)
		.output(ImageProject)
		.mutation(async ({ ctx, input }) => {
			const project = await imageProjectsOf(ctx).create(input.name);
			auditStack(ctx, "image.project.create", input.name);
			return project;
		}),

	update: authedProcedure
		.input(ImageProjectUpdateInput)
		.output(ImageProject)
		.mutation(async ({ ctx, input }) => {
			refuseWithheld(Object.entries(input.buildArgs));
			const project = await imageProjectsOf(ctx).update(input.name, {
				dockerfile: input.dockerfile,
				buildArgs: input.buildArgs,
			});
			// the names of the build args, never their values
			auditStack(ctx, "image.project.update", input.name, {
				dockerfile: input.dockerfile,
				buildArgs: Object.keys(input.buildArgs).sort(),
			});
			return project;
		}),

	/** Queues a build; one build runs at a time, the others wait. */
	build: authedProcedure
		.input(ImageBuildInput)
		.output(ImageBuild)
		.mutation(async ({ ctx, input }) => {
			const build = await imageProjectsOf(ctx).build(input.name);
			auditStack(ctx, "image.build", `local/${input.name}`, {
				number: build.number,
			});
			return build;
		}),

	/** Points `local/<name>:latest` at an earlier build, with no rebuild. */
	useAsLatest: authedProcedure
		.input(UseAsLatestInput)
		.output(ImageProject)
		.mutation(async ({ ctx, input }) => {
			const project = await imageProjectsOf(ctx).useAsLatest(
				input.name,
				input.number,
			);
			auditStack(ctx, "image.use-latest", `local/${input.name}`, {
				number: input.number,
			});
			return project;
		}),

	delete: authedProcedure
		.input(ImageProjectRefInput)
		.output(z.object({ ok: z.literal(true) }))
		.mutation(async ({ ctx, input }) => {
			await imageProjectsOf(ctx).delete(input.name);
			auditStack(ctx, "image.project.delete", input.name);
			return { ok: true as const };
		}),
});
