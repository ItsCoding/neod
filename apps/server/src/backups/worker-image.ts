import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DockerDriver } from "@neo/host";
import { localImageRef, type NEO_WORKER_IMAGES } from "@neo/shared";

// The images of neo's workers (the iCloud worker, the Takeout worker). The install builds them (stage 72) from the folders the
// release ships; this builds one when it is not there (a development host, or the owner pruned all unused images). Base and
// dependencies are pinned in each folder, and the tag changes with its content, so an update builds the new one and never runs
// an old one.
//
// A tag is a name anybody with Docker rights can move to another image, and a worker is handed secrets (the Apple password) or
// reads untrusted archives. So neo runs a worker by the ID of the image it (or the installer) built, never by the tag.

/** What differs between the workers' images. `name` and `label` come from `NEO_WORKER_IMAGES`. */
export interface WorkerImageSpec {
	name: (typeof NEO_WORKER_IMAGES)[number]["name"];
	/** The worker's folder below the server's code (`<release>/app/icloud/`). */
	context: string;
	/** The label of an image built for the worker's `IMAGE_TAG`; its value is the tag. */
	label: (typeof NEO_WORKER_IMAGES)[number]["label"];
	/** The line the job log gets while it builds. */
	buildingLine: string;
}

/** The image neo built for a tag of the folder's content. */
export interface TrustedImage {
	tag: string;
	id: string;
}
export interface ImageTrust {
	get(): TrustedImage | null;
	set(image: TrustedImage): void;
}

export async function workerImageTag(context: string): Promise<string> {
	return (await readFile(join(context, "IMAGE_TAG"), "utf8")).trim();
}

export const workerImageRef = async (
	spec: Pick<WorkerImageSpec, "name" | "context">,
) => localImageRef(spec.name, await workerImageTag(spec.context));

const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;

/** `IMAGE_ID` next to `IMAGE_TAG`: written by the installer (root) for the image it built; the server cannot write there. */
async function releaseImageId(context: string): Promise<string | null> {
	const id = (
		await readFile(join(context, "IMAGE_ID"), "utf8").catch(() => "")
	).trim();
	return IMAGE_ID.test(id) ? id : null;
}

/** The ID of the worker's image to run: a trusted one that is still there, else a new build (recorded as the trusted one). */
export async function ensureWorkerImage(
	docker: Pick<DockerDriver, "images" | "buildImage">,
	trust: ImageTrust,
	spec: WorkerImageSpec,
	opts: { onLine?: (line: string) => void; signal?: AbortSignal } = {},
): Promise<string> {
	const { context } = spec;
	const tag = await workerImageTag(context);
	const ref = localImageRef(spec.name, tag);
	const images = await docker.images();
	const recorded = trust.get();
	// The release's own file first: the installer (root) wrote it, and it names the image that a kept release, and so a cleanup that
	// spares what releases name, knows. What neo recorded itself is the second choice (a host the installer could not build for).
	const candidates = [
		await releaseImageId(context),
		recorded?.tag === tag ? recorded.id : null,
	];
	for (const id of candidates) {
		if (id === null || !images.some((i) => i.id === id)) continue;
		if (recorded?.tag !== tag || recorded.id !== id) trust.set({ tag, id });
		const named = images.find((i) => i.repoTags.includes(ref));
		if (named && named.id !== id)
			opts.onLine?.(
				`The name ${ref} was moved to another image; neod runs the one it built`,
			);
		return id;
	}
	opts.onLine?.(spec.buildingLine);
	const { imageId } = await docker.buildImage(
		{
			context,
			release: true,
			dockerfile: "Dockerfile",
			tags: [ref],
			buildArgs: {},
			// the same label as the installer's build: the image is neo's worker for this tag, which neo's cleanup leaves alone
			labels: { [spec.label]: tag },
		},
		{
			...(opts.onLine ? { onLine: opts.onLine } : {}),
			...(opts.signal ? { signal: opts.signal } : {}),
		},
	);
	trust.set({ tag, id: imageId });
	return imageId;
}
