import type { DockerDriver } from "@neo/host";
import { IMAGE_PROJECTS, localImageRef, NeoError } from "@neo/shared";
import type { StackFiles } from "../../stacks/files-snapshot.js";
import type { StackStore } from "../../stacks/store.js";
import type { BuildRow, ImageProjectStore, ProjectRow } from "./store.js";

// Which builds of a project keep their tag: the newest 5 that succeeded, the build `:latest` points to, and any build a
// stack uses (a running container runs its image, or a deployed revision names its `b<N>` tag). The others lose their tag
// and their snapshot ref and become `removed`; the build row stays as history.

export interface RetentionInput {
	/** Every build of the project. */
	builds: BuildRow[];
	keep: number;
	/** The image ids that running containers were created from. */
	usedImageIds: Set<string>;
	/** The `b<N>` tags that deployed revisions name (`"b3"`). */
	deployedTags: Set<string>;
	/** The image `:latest` points to. */
	latestImageId: string | null;
}

/** The numbers of the builds whose tags go, newest first. */
export function chooseRemovals(input: RetentionInput): number[] {
	const succeeded = input.builds
		.filter((b) => b.state === "succeeded")
		.sort((a, b) => b.number - a.number);
	const newest = new Set(succeeded.slice(0, input.keep).map((b) => b.number));
	return succeeded
		.filter(
			(b) =>
				!newest.has(b.number) &&
				!(b.imageId !== null && input.usedImageIds.has(b.imageId)) &&
				!input.deployedTags.has(`b${b.number}`) &&
				!(b.imageId !== null && b.imageId === input.latestImageId),
		)
		.map((b) => b.number);
}

export interface RetentionDeps {
	docker: DockerDriver;
	store: ImageProjectStore;
	stacks: StackStore;
	files: StackFiles;
	/** Called for what could not be removed. */
	onError?(error: unknown): void;
}

/** The `b<N>` tags of `local/<name>` that a deployed revision of any stack names. */
function deployedTagsOf(stacks: StackStore, name: string): Set<string> {
	const tags = new Set<string>();
	const prefix = `local/${name}:`;
	for (const stack of stacks.list()) {
		if (stack.deployedRev === null) continue;
		for (const image of stacks.revision(stack.id, stack.deployedRev)?.images ??
			[]) {
			if (image.image.startsWith(prefix)) {
				const tag = image.image.slice(prefix.length);
				if (/^b\d+$/.test(tag)) tags.add(tag);
			}
		}
	}
	return tags;
}

/**
 * Applies the retention to one project: removes the tag `b<N>` of every build `chooseRemovals` names, deletes its ref in
 * the project's repository and marks the row `removed`. A tag Docker refuses to remove (a stopped container uses the
 * image) leaves the build as it is. Returns the numbers that were removed.
 */
export async function applyRetention(
	deps: RetentionDeps,
	project: ProjectRow,
	/** How many of the newest succeeded builds keep their tag (an offloaded app keeps fewer); the in-use rules still hold. */
	keep: number = IMAGE_PROJECTS.KEEP_BUILDS,
): Promise<number[]> {
	const builds = deps.store.builds(project.id);
	const images = await deps.docker.images();
	const latestId =
		images.find((i) =>
			i.repoTags.includes(localImageRef(project.name, "latest")),
		)?.id ?? null;
	const used = new Set((await deps.docker.containers()).map((c) => c.imageId));
	const chosen = chooseRemovals({
		builds,
		keep,
		usedImageIds: used,
		deployedTags: deployedTagsOf(deps.stacks, project.name),
		latestImageId: latestId,
	});
	const removed: number[] = [];
	for (const number of chosen) {
		const row = builds.find((b) => b.number === number);
		if (!row) continue;
		const ref = localImageRef(project.name, `b${number}`);
		try {
			// a tag that is already gone is fine: the build is removed all the same
			if (images.some((i) => i.repoTags.includes(ref)))
				await deps.docker.removeImageTag(ref);
		} catch (error) {
			if (!(error instanceof NeoError && error.code === "NOT_FOUND")) {
				deps.onError?.(error);
				continue;
			}
		}
		removed.push(number);
		deps.store.updateBuild(row.id, { state: "removed" });
	}
	if (removed.length > 0)
		await deps.files
			.dropRefs({
				id: project.id,
				refs: removed.map((n) => `refs/neo/b${n}`),
			})
			.catch((error) => deps.onError?.(error));
	return removed;
}
