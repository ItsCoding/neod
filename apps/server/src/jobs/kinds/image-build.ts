import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	BuildArgs,
	DockerfilePath,
	IMAGE_PROJECTS,
	ImageProjectNameNotNeos,
	localImageRef,
	NeoError,
} from "@neo/shared";
import { z } from "zod";
import { APP_SNAPSHOT_EXCLUDES } from "../../apps/contract.js";
import {
	assertBuildFlags,
	assertDockerfileFile,
	assertProjectFolders,
} from "../../docker/image-projects/dockerfile.js";
import { imageProjectFiles } from "../../docker/image-projects/files.js";
import { applyRetention } from "../../docker/image-projects/retention.js";
import { ImageProjectStore } from "../../docker/image-projects/store.js";
import { envJobDeps, type StackJobDeps } from "../../stacks/job-deps.js";
import { StackStore } from "../../stacks/store.js";
import { defineJob, type JobContext } from "../service.js";

export const ImageBuildParams = z.object({
	projectId: z.string(),
	// the worker's name is checked where the build runs, too: a project row from anywhere must not tag it
	name: ImageProjectNameNotNeos,
	number: z.number().int().positive(),
	dockerfile: DockerfilePath,
	buildArgs: BuildArgs,
});
export type ImageBuildParams = z.infer<typeof ImageBuildParams>;

const MAX_ERROR = 300;

/** The last line of an error that says something, cut to what the Builds tab shows. */
function lastLine(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	const lines = text
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l !== "");
	return (lines.at(-1) ?? "The build failed").slice(0, MAX_ERROR);
}

/**
 * One build of an image project: the project's files are committed to its repository first (so a build can be traced to
 * the files it was made from), then `docker build` runs over the folder, and the tags `b<N>` and `latest` are checked.
 * The build row is the job's record: the job writes it, and the service settles a row whose job died without doing so.
 */
async function run(
	ctx: JobContext<ImageBuildParams>,
	deps: StackJobDeps,
): Promise<Record<string, unknown>> {
	const { projectId, name, number, dockerfile, buildArgs } = ctx.params;
	const store = new ImageProjectStore(deps.db);
	const row = store.build(projectId, number);
	const project = store.byId(projectId);
	if (!row || !project)
		throw new NeoError(
			"NOT_FOUND",
			`The build ${name} #${number} does not exist`,
		);
	const files =
		deps.imageFiles ?? imageProjectFiles(deps.roots.state, deps.clock);
	// the project's own folder (an app below the apps folder), else the default place
	const folder =
		project.folder ?? join(deps.roots.projects, IMAGE_PROJECTS.FOLDER, name);
	let step = 0;
	const begin = (index: number, message: string) => {
		step = index;
		ctx.step(index, "running");
		ctx.progress(null, message);
	};
	try {
		// ---- 1. snapshot ----
		begin(0, "Saving the files");
		// the folders are written by the owner's containers too: no link may stand in for .images or the project's folder
		await assertProjectFolders(dirname(folder), folder);
		const previous =
			store
				.builds(projectId)
				.find((b) => b.number < number && b.filesCommit !== null)
				?.filesCommit ?? null;
		const snap = await files.snapshot({
			id: projectId,
			dir: folder,
			rev: number,
			// an app leaves out what its dev stack and its builds make in the folder
			excludePaths: project.appTemplate ? [...APP_SNAPSHOT_EXCLUDES] : [],
			// every file of the folder is the project's: nothing belongs to another tab
			rules: {
				alwaysExclude: [],
				...(deps.filesMaxBytes === undefined
					? {}
					: { maxBytes: deps.filesMaxBytes }),
			},
			previousCommit: previous,
			refName: `refs/neo/b${number}`,
		});
		if (snap.commit !== null) {
			store.updateBuild(row.id, { filesCommit: snap.commit, filesNote: null });
			ctx.log(`Files: ${snap.changed?.total ?? 0} changed`);
		} else {
			// a failure of the snapshot never fails the build
			store.updateBuild(row.id, { filesNote: snap.note });
			ctx.log(`Files not versioned: ${snap.note ?? "unknown reason"}`);
		}
		ctx.step(0, "done");

		// ---- 2. build ----
		begin(1, "Building the image");
		// the folder is written by the owner's containers too: the Dockerfile is looked at again now
		await assertDockerfileFile(folder, dockerfile);
		// final review M-3: no step of the build gets the host network or an insecure sandbox
		assertBuildFlags(await readFile(join(folder, dockerfile), "utf8"));
		const tags = [
			localImageRef(name, `b${number}`),
			localImageRef(name, "latest"),
		];
		ctx.log(`Building ${tags.join(" and ")}`);
		const { imageId } = await ctx.host.docker.buildImage(
			{ context: folder, dockerfile, tags, buildArgs },
			{ onLine: (line) => ctx.log(line), signal: ctx.signal },
		);
		ctx.step(1, "done");

		// ---- 3. tag ----
		begin(2, "Tagging");
		const images = await ctx.host.docker.images();
		for (const tag of tags)
			if (!images.some((i) => i.id === imageId && i.repoTags.includes(tag)))
				await ctx.host.docker.tagImage(
					images.find((i) => i.id === imageId)?.repoTags[0] ?? tags[0] ?? "",
					tag,
				);
		store.updateBuild(row.id, {
			state: "succeeded",
			imageId,
			sizeBytes: images.find((i) => i.id === imageId)?.sizeBytes ?? null,
			finishedAt: deps.clock(),
			error: null,
		});
		const removed = await applyRetention(
			{
				docker: ctx.host.docker,
				store,
				stacks: new StackStore(deps.db),
				files,
				onError: (error) => ctx.log(`Retention: ${lastLine(error)}`),
			},
			project,
		);
		if (removed.length > 0)
			ctx.log(`Retention: removed ${removed.map((n) => `b${n}`).join(", ")}`);
		ctx.step(2, "done");
		return { number, imageId };
	} catch (error) {
		const cancelled = ctx.signal.aborted;
		store.updateBuild(row.id, {
			state: cancelled ? "cancelled" : "failed",
			finishedAt: deps.clock(),
			error: cancelled ? null : lastLine(error),
		});
		if (!cancelled) ctx.step(step, "failed");
		throw error;
	}
}

export function createImageBuildJob(getDeps: () => StackJobDeps) {
	return defineJob({
		kind: "image.build",
		params: ImageBuildParams,
		steps: () => ["Snapshot files", "Build", "Tag"],
		target: (p) => `local/${p.name}`,
		run: (ctx) => run(ctx, getDeps()),
	});
}

export const imageBuildJob = createImageBuildJob(() => envJobDeps());
