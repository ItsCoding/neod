import { z } from "zod";
import { JobId } from "./jobs.js";
import { StackFilePath } from "./stacks.js";
import { EpochMs } from "./terminal.js";

// Image projects: a folder with a Dockerfile under `<NEO_STACKS_ROOT>/.images/<name>/` that neo builds into
// `local/<name>:b<N>` and `local/<name>:latest`. Any stack can use those tags.

export const IMAGE_PROJECTS = {
	/** The reserved folder of the Stacks place that holds the projects. */
	FOLDER: ".images",
	/** The registry-less namespace of the tags neo builds. */
	NAMESPACE: "local",
	/** Succeeded builds kept besides the ones a stack uses. */
	KEEP_BUILDS: 5,
	MAX_BUILD_ARGS: 50,
	MAX_BUILD_ARG_VALUE: 1000,
} as const;

const Count = z.number().int().nonnegative();

/** Docker's path-component rule within lower case, digits and `-_.`: 2 to 63 characters. */
export const ImageProjectName = z
	.string()
	.min(2)
	.max(63)
	.regex(/^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/);
export type ImageProjectName = z.infer<typeof ImageProjectName>;

const BuildArgName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/);
const BuildArgValue = z
	.string()
	.max(IMAGE_PROJECTS.MAX_BUILD_ARG_VALUE)
	.refine((value) => !/[\0\n\r]/.test(value), {
		message: "must not contain a NUL or a line break",
	});

/** Build arguments: plain values (they are visible in the image history), never secrets. */
export const BuildArgs = z
	.record(BuildArgName, BuildArgValue)
	.refine((args) => Object.keys(args).length <= IMAGE_PROJECTS.MAX_BUILD_ARGS, {
		message: `at most ${IMAGE_PROJECTS.MAX_BUILD_ARGS} build args`,
	});
export type BuildArgs = z.infer<typeof BuildArgs>;

/** The Dockerfile, relative to the project folder. */
export const DockerfilePath = StackFilePath.default("Dockerfile");
export type DockerfilePath = z.infer<typeof DockerfilePath>;

export const ImageBuildState = z.enum([
	"queued",
	"running",
	"succeeded",
	"failed",
	"cancelled",
	"removed",
]);
export type ImageBuildState = z.infer<typeof ImageBuildState>;

export const ImageProject = z.object({
	id: z.string(),
	name: ImageProjectName,
	dockerfile: z.string(),
	buildArgs: z.record(z.string(), z.string()),
	/** The build args' values are shown only with full access on this network; each one is `WITHHELD` here. */
	withheld: z.literal(true).optional(),
	createdAt: EpochMs,
	updatedAt: EpochMs,
	/** The build `local/<name>:latest` points to (null before the first build). */
	latest: z.object({ number: Count, imageId: z.string() }).nullable(),
	/** The base image of the Dockerfile, and whether a newer one is known on this host. */
	baseImage: z
		.object({ ref: z.string(), updateAvailable: z.boolean() })
		.nullable(),
	/** Stacks whose containers run an older build than `:latest`. */
	staleStacks: z.array(z.string()),
});
export type ImageProject = z.infer<typeof ImageProject>;

export const ImageBuild = z.object({
	id: z.string(),
	number: z.number().int().positive(),
	state: ImageBuildState,
	startedAt: EpochMs.nullable(),
	finishedAt: EpochMs.nullable(),
	imageId: z.string().nullable(),
	sizeBytes: Count.nullable(),
	jobId: JobId.nullable(),
	error: z.string().nullable(),
	isLatest: z.boolean(),
	/** Why the files of this build were not versioned. */
	filesNote: z.string().nullable(),
});
export type ImageBuild = z.infer<typeof ImageBuild>;

/** `local/neo-icloud` is the iCloud worker's image: nothing else may take its name. */
export const ICLOUD_IMAGE_NAME = "neo-icloud";
/** The label of an image that neo (the installer's stage 72 or the server) built for the worker's `IMAGE_TAG`; its value is the tag. */
export const ICLOUD_IMAGE_LABEL = "neo.icloud.tag";
/** The name an image that a kept release runs keeps when a newer build took its tag: `local/neo-icloud:kept-<hex of the ID>`. */
export const ICLOUD_KEPT_TAG = /^local\/neo-icloud:kept-[0-9a-f]{64}$/;
/** `local/neo-takeout` is the Google Photos import's worker image (it reads untrusted archives): nothing else may take its name. */
export const TAKEOUT_IMAGE_NAME = "neo-takeout";
export const TAKEOUT_IMAGE_LABEL = "neo.takeout.tag";
export const TAKEOUT_KEPT_TAG = /^local\/neo-takeout:kept-[0-9a-f]{64}$/;

/** The images neo builds for its own workers, each with the folder of the release that holds its code. */
export const NEO_WORKER_IMAGES = [
	{
		name: ICLOUD_IMAGE_NAME,
		label: ICLOUD_IMAGE_LABEL,
		keptTag: ICLOUD_KEPT_TAG,
		folder: "icloud",
	},
	{
		name: TAKEOUT_IMAGE_NAME,
		label: TAKEOUT_IMAGE_LABEL,
		keptTag: TAKEOUT_KEPT_TAG,
		folder: "takeout",
	},
] as const;
/** Every label that marks one of them: neo's image prune leaves an image that carries one. */
export const NEO_WORKER_IMAGE_LABELS: readonly string[] = NEO_WORKER_IMAGES.map(
	(w) => w.label,
);
export const isNeoWorkerImageName = (name: string): boolean =>
	NEO_WORKER_IMAGES.some((w) => w.name === name);
/** Any tag or digest of a worker image's name, also spelled the way Docker reads the same name (`docker.io/…`). */
export const isNeoWorkerImageRef = (ref: string): boolean =>
	NEO_WORKER_IMAGES.some((w) =>
		new RegExp(
			`^((index\\.|registry-1\\.)?docker\\.io/(library/)?)?${IMAGE_PROJECTS.NAMESPACE}/${w.name}([:@]|$)`,
		).test(ref),
	);
/** A project name that is not a worker's: asked again where a build runs, not only when a project is made. */
export const ImageProjectNameNotNeos = ImageProjectName.refine(
	(name) => !isNeoWorkerImageName(name),
	{ message: "neod uses that name itself" },
);

export const ImageProjectCreateInput = z.object({
	name: ImageProjectNameNotNeos,
});
export type ImageProjectCreateInput = z.infer<typeof ImageProjectCreateInput>;

export const ImageProjectRefInput = z.object({ name: ImageProjectName });
export type ImageProjectRefInput = z.infer<typeof ImageProjectRefInput>;

export const ImageProjectUpdateInput = z.object({
	name: ImageProjectName,
	dockerfile: DockerfilePath,
	buildArgs: BuildArgs,
});
export type ImageProjectUpdateInput = z.infer<typeof ImageProjectUpdateInput>;

export const ImageBuildInput = z.object({ name: ImageProjectName });
export type ImageBuildInput = z.infer<typeof ImageBuildInput>;

export const UseAsLatestInput = z.object({
	name: ImageProjectName,
	number: z.number().int().positive(),
});
export type UseAsLatestInput = z.infer<typeof UseAsLatestInput>;

/** `local/<name>:<tag>`. */
export function localImageRef(name: string, tag: string): string {
	return `${IMAGE_PROJECTS.NAMESPACE}/${name}:${tag}`;
}

/**
 * True for a reference that starts with the literal `local/`. Docker would read it as the Docker Hub namespace
 * `docker.io/local/…`, so neo never pulls such a reference.
 */
export function isLocalImageRef(ref: string): boolean {
	return ref.startsWith(`${IMAGE_PROJECTS.NAMESPACE}/`);
}
