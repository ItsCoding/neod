import type {
	BoxedDocker,
	ContainerRecord,
	DockerDriver,
	ImageRecord,
} from "@neo/host";
import {
	type BoxId,
	ImageInfo,
	type ImagePruneResult,
	type ImagePullInput,
	type ImageUpdateInput,
	isLocalImageRef,
	NeoError,
	type ShownRows,
	type StackName,
	shownRows,
} from "@neo/shared";
import type { JobService } from "../jobs/service.js";
import { isFinal } from "../jobs/store.js";
import { OpQueue } from "../ops/queue.js";
import { driverOf, otherBox } from "./box-of.js";
import type { ImageUpdates } from "./update-check.js";
import { localUpdateOf, repoKey } from "./update-check.js";

export interface ImageHost {
	docker: DockerDriver;
	boxes?: BoxedDocker;
	shown?: ShownRows;
	jobs: JobService;
	updates: ImageUpdates;
	clock: () => number;
	/** The stacks that run `ref` and are deployed again by an update (3.5's auto trigger, gated on new risks). */
	redeploy: (stack: string) => Promise<unknown>;
	onError?: (error: unknown) => void;
	/** The IDs of images a prune leaves alone (the iCloud worker's, which an installed release runs by), given the image list. */
	keepImages?: (images: ImageRecord[]) => Promise<string[]>;
}

const LOCAL_NOT_PULLED = "local images are built, not pulled";

/** `repo:tag` into its parts (the tag after the last slash). */
function splitTag(ref: string): { repo: string; tag: string } {
	const slash = ref.lastIndexOf("/");
	const colon = ref.lastIndexOf(":");
	return colon > slash
		? { repo: ref.slice(0, colon), tag: ref.slice(colon + 1) }
		: { repo: ref, tag: "latest" };
}

/**
 * The containers that hold an image: those made from it, whatever its names point to by now. One whose image is not in the
 * list at all is counted by the name it was made from.
 */
function holders(
	image: ImageRecord,
	reference: string | null,
	containers: ContainerRecord[],
	listed: ReadonlySet<string>,
): ContainerRecord[] {
	return containers.filter((c) =>
		listed.has(c.imageId)
			? c.imageId === image.id
			: reference !== null && referenceOf(c.image) === reference,
	);
}

const stacksOf = (containers: ContainerRecord[]): StackName[] =>
	[
		...new Set(
			containers.flatMap((c) => (c.project ? [c.project as StackName] : [])),
		),
	].sort();

/** `local/hello` is `local/hello:latest`: the image list names the tag. */
function referenceOf(ref: string): string {
	return isLocalImageRef(ref) && splitTag(ref).tag === "latest"
		? `${splitTag(ref).repo}:latest`
		: ref;
}

/** Images: the list joined with who uses them and the update check, removal, prune, and the two jobs. */
export class ImageService {
	private readonly queue: OpQueue<"pull" | "update">;
	private readonly shown: ShownRows;

	constructor(private readonly h: ImageHost) {
		this.queue = new OpQueue({ clock: h.clock });
		this.shown = h.shown ?? shownRows(() => {});
	}

	/** Which stacks (by name) run an image, and how many containers use it, by reference. */
	private async users(
		all?: ContainerRecord[],
	): Promise<Map<string, { stacks: Set<StackName>; containers: number }>> {
		const out = new Map<
			string,
			{ stacks: Set<StackName>; containers: number }
		>();
		for (const c of all ?? (await this.h.docker.containers({ all: true }))) {
			const key = referenceOf(c.image);
			const entry = out.get(key) ?? {
				stacks: new Set<StackName>(),
				containers: 0,
			};
			entry.containers += 1;
			// the compose project of a stack is its name; projects started outside neo count too (they use the image)
			if (c.project) entry.stacks.add(c.project as StackName);
			out.set(key, entry);
		}
		return out;
	}

	/** This server's images; with `boxes`, those of the other boxes after them. */
	async list(o: { boxes?: boolean } = {}): Promise<ImageInfo[]> {
		const [here, away] = await Promise.all([
			this.listHere(),
			o.boxes ? this.ofBoxes() : [],
		]);
		return this.shown("images", ImageInfo, [...here, ...away]);
	}

	/**
	 * The images of the other boxes, one entry per tag. Containers of the same box count; no stack is named (none is on another
	 * box yet) and no update is looked for (the check is this server's).
	 */
	private async ofBoxes(): Promise<ImageInfo[]> {
		if (!this.h.boxes) return [];
		const [images, containers] = await Promise.all([
			this.h.boxes.remote.images(),
			this.h.boxes.remote.containers({ all: true }),
		]);
		return images.flatMap((image) => {
			const there = containers.filter((c) => c.box === image.box);
			const listed = new Set(
				images.filter((i) => i.box === image.box).map((i) => i.id),
			);
			const tags: (string | null)[] =
				image.repoTags.length > 0 ? image.repoTags : [null];
			return tags.map((reference): ImageInfo => {
				const named = reference === null ? null : splitTag(reference);
				return {
					id: image.id,
					sizeBytes: image.sizeBytes,
					createdAt: image.createdAt,
					repo: named?.repo ?? null,
					tag: named?.tag ?? null,
					digest: image.repoDigests[0]?.split("@")[1] ?? null,
					usedBy: [],
					containers: holders(image, reference, there, listed).length,
					update: null,
					box: image.box,
					offline: image.offline,
					...(image.seenAt === null ? {} : { seenAt: image.seenAt }),
				};
			});
		});
	}

	private async listHere(): Promise<ImageInfo[]> {
		const [images, containers] = await Promise.all([
			this.h.docker.images(),
			this.h.docker.containers({ all: true }),
		]);
		const users = await this.users(containers);
		const listed = new Set(images.map((i) => i.id));
		const now = this.h.clock();
		const out: ImageInfo[] = [];
		for (const image of images) {
			const base = {
				id: image.id,
				sizeBytes: image.sizeBytes,
				createdAt: image.createdAt,
			};
			if (image.repoTags.length === 0) {
				const held = holders(image, null, containers, listed);
				out.push({
					...base,
					repo: null,
					tag: null,
					digest: image.repoDigests[0]?.split("@")[1] ?? null,
					usedBy: stacksOf(held),
					containers: held.length,
					update: null,
				});
				continue;
			}
			for (const reference of image.repoTags) {
				const { repo, tag } = splitTag(reference);
				const digest =
					image.repoDigests
						.find((d) => repoKey(d) === repoKey(reference))
						?.split("@")[1] ??
					image.repoDigests[0]?.split("@")[1] ??
					null;
				const held = holders(image, reference, containers, listed);
				out.push({
					...base,
					repo,
					tag,
					digest,
					// the apps that run it, and those that name it (an update of the name deploys them again)
					usedBy: [
						...new Set([
							...stacksOf(held),
							...(users.get(reference)?.stacks ?? []),
						]),
					].sort(),
					containers: held.length,
					// a local image has no registry to wait for: the answer is Docker's, worked out from the lists above (no
					// Docker call, no write) so "newer local build available" appears with the build and goes with the redeploy.
					// Only `:latest` has the meaning; a `b<N>` tag is a fixed build.
					update: isLocalImageRef(reference)
						? tag === "latest"
							? localUpdateOf(reference, images, containers, now)
							: null
						: this.h.updates.status(reference),
				});
			}
		}
		return out;
	}

	private find(images: ImageRecord[], id: string): ImageRecord | undefined {
		const bare = id.replace(/^sha256:/, "");
		return images.find((i) => i.id.replace(/^sha256:/, "").startsWith(bare));
	}

	/** Removes an unused image. An image a container (running or not) uses is CONFLICT and names the stack. */
	async remove(id: string, box?: BoxId): Promise<void> {
		const docker = driverOf(this.h.docker, this.h.boxes, box);
		const [images, containers] = await Promise.all([
			docker.images(),
			docker.containers({ all: true }),
		]);
		// on another box a compose project is no stack of this panel: the refusal counts its containers
		const users = await this.users(
			otherBox(box)
				? containers.map((c) => ({ ...c, project: null }))
				: containers,
		);
		const image = this.find(images, id);
		if (!image) throw new NeoError("NOT_FOUND", "No such image");
		for (const tag of [
			...image.repoTags,
			image.id,
			image.id.replace(/^sha256:/, ""),
		]) {
			const use = users.get(tag);
			if (use && use.containers > 0) {
				const names = [...use.stacks];
				throw new NeoError(
					"CONFLICT",
					names.length > 0
						? `The image is used by the stack ${names.join(", ")}`
						: `The image is used by ${use.containers} container${use.containers === 1 ? "" : "s"}`,
				);
			}
		}
		await docker.removeImage(image.id);
	}

	/**
	 * Dangling images only, or (`all`) every image no container uses. Docker itself never removes an image in use. With
	 * `only`, none that is not in it: what a dialog showed, not what turned up since.
	 */
	async prune(
		all: boolean,
		box?: BoxId,
		only?: readonly string[],
	): Promise<ImagePruneResult> {
		const listed = only ? { only } : {};
		// what a prune of this server leaves alone says nothing about another box, which keeps its labelled images by itself
		if (otherBox(box))
			return driverOf(this.h.docker, this.h.boxes, box).pruneImages({
				all,
				...listed,
			});
		const keep = this.h.keepImages
			? await this.h.keepImages(await this.h.docker.images())
			: [];
		return this.h.docker.pruneImages({
			all,
			...listed,
			...(keep.length > 0 ? { keep } : {}),
		});
	}

	/** What an image operation of this service is under way on, if one is. */
	busyWith(): string | null {
		return this.queue.active();
	}

	async checkUpdates(): Promise<ImageInfo[]> {
		await this.h.updates.checkAll({ manual: true });
		return this.list();
	}

	async pull(input: ImagePullInput): Promise<{ jobId: string }> {
		if (isLocalImageRef(input.ref))
			throw new NeoError("INVALID", LOCAL_NOT_PULLED);
		const box = otherBox(input.box);
		// a box that does not exist is refused before there is a job
		if (box) driverOf(this.h.docker, this.h.boxes, box);
		return this.queue.run(
			box ? `image:${box}:${input.ref}` : `image:${input.ref}`,
			input.opId,
			"pull",
			async () => {
				const job = await this.h.jobs.start("image.pull", {
					ref: input.ref,
					...(box ? { box } : {}),
				});
				return { jobId: job.id };
			},
		);
	}

	/**
	 * Pulls the tag again; with `redeploy`, every stack that runs it is deployed once the pull succeeded. A local image has
	 * nothing to pull: with `redeploy` the job goes straight to the redeploy, without it the call is refused.
	 */
	async update(input: ImageUpdateInput): Promise<{ jobId: string }> {
		if (isLocalImageRef(input.ref) && !input.redeploy)
			throw new NeoError("INVALID", LOCAL_NOT_PULLED);
		return this.queue.run(
			`image:${input.ref}`,
			input.opId,
			"update",
			async () => {
				const job = await this.h.jobs.start("image.update", {
					ref: input.ref,
					redeploy: input.redeploy,
				});
				if (input.redeploy) this.redeployWhenDone(job.id, input.ref);
				return { jobId: job.id };
			},
		);
	}

	private redeployWhenDone(jobId: string, ref: string): void {
		const unwatch = this.h.jobs.watch(jobId, (view) => {
			if (!isFinal(view.state)) return;
			queueMicrotask(() => unwatch());
			if (view.state !== "succeeded") return;
			void (async () => {
				let stacks: Iterable<StackName> = [];
				try {
					stacks = (await this.users()).get(ref)?.stacks ?? [];
				} catch (error) {
					// Docker does not say who runs the image: nothing is deployed, and that is told
					this.h.onError?.(error);
				}
				for (const name of stacks) {
					try {
						await this.h.redeploy(name);
					} catch (error) {
						this.h.onError?.(error);
					}
				}
				// the new digest is what the registry has now: the update flag goes away at the next check
				await this.h.updates
					.check(ref)
					.catch((error) => this.h.onError?.(error));
			})();
		});
	}
}
