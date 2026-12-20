import type { ContainerRecord, ImageRecord } from "@neo/host";
import { isLocalImageRef } from "@neo/shared";

// A stack on `local/<name>:latest`: an update is a newer build under the same tag, so the stack's previous revision (which
// names the tag, and has no digest to pin) would deploy the new image again. Before the update the run pins the image the
// containers run now with a tag of its own; a rollback moves `latest` back to it first.

export interface LocalPin {
	/** The reference of the stack (`local/<name>:<tag>`, the tag spelled out). */
	ref: string;
	/** The tag that holds the old image for this run (`local/<name>:autoupdate-<run>`). */
	tag: string;
	imageId: string;
	/** The local tag the pin was made from (`local/<name>:b<N>`). */
	from: string;
}

export interface PinDeps {
	containers(): Promise<ContainerRecord[]>;
	images(): Promise<ImageRecord[]>;
	tagImage(source: string, target: string): Promise<void>;
	removeImageTag(ref: string): Promise<void>;
}

export type PinResult =
	{ ok: true; pins: LocalPin[] } | { ok: false; reason: string };

/** `local/mine` is `local/mine:latest`; a registry port is not a tag. */
export function withTag(ref: string): string {
	const slash = ref.lastIndexOf("/");
	return ref.indexOf(":", slash + 1) === -1 ? `${ref}:latest` : ref;
}

const repoOf = (ref: string): string => ref.slice(0, ref.lastIndexOf(":"));

/**
 * Pins what the containers of the stack run now for each local reference. Null-safe: when one cannot be pinned (nothing
 * runs it, the containers disagree, the image has no other local tag to take the pin from) none stays and the reason says
 * which, so the caller can leave the update to the owner.
 */
export async function pinLocalImages(
	d: PinDeps,
	stack: string,
	refs: string[],
	runId: string,
): Promise<PinResult> {
	const made: LocalPin[] = [];
	const undo = async () => {
		for (const pin of made.splice(0))
			await d.removeImageTag(pin.tag).catch(() => {});
	};
	try {
		const containers = await d.containers();
		const images = await d.images();
		for (const raw of refs) {
			const ref = withTag(raw);
			if (!isLocalImageRef(ref)) continue;
			const running = containers.filter(
				(c) => c.state === "running" && withTag(c.image) === ref,
			);
			const ids = [...new Set(running.map((c) => c.imageId))];
			if (ids.length === 0) {
				await undo();
				return {
					ok: false,
					reason: `nothing of ${stack} runs ${ref} now, so the image to go back to is not known`,
				};
			}
			if (ids.length > 1) {
				await undo();
				return {
					ok: false,
					reason: `the containers of ${stack} run different builds of ${ref}`,
				};
			}
			const imageId = ids[0] as string;
			const tags = (
				images.find((i) => i.id === imageId)?.repoTags ?? []
			).filter((t) => isLocalImageRef(t) && t !== ref);
			const from = tags.find((t) => /:b\d+$/.test(t)) ?? tags[0];
			if (!from) {
				await undo();
				return {
					ok: false,
					reason: `the build of ${ref} that runs now has no tag of its own to keep it by`,
				};
			}
			const tag = `${repoOf(ref)}:autoupdate-${runId.slice(0, 8)}`;
			await d.tagImage(from, tag);
			made.push({ ref, tag, imageId, from });
		}
		return { ok: true, pins: [...made] };
	} catch (error) {
		await undo();
		return {
			ok: false,
			reason:
				`docker could not pin the image: ${error instanceof Error ? error.message : String(error)}`.slice(
					0,
					200,
				),
		};
	}
}

/** Moves each reference back to the image its pin holds (a rollback). */
export async function restoreLocalPins(
	d: Pick<PinDeps, "tagImage">,
	pins: LocalPin[],
): Promise<void> {
	for (const pin of pins) await d.tagImage(pin.tag, pin.ref);
}

/** Drops the pin tags of a run that worked (best effort: a tag that stays costs nothing). */
export async function forgetLocalPins(
	d: Pick<PinDeps, "removeImageTag">,
	pins: LocalPin[],
): Promise<void> {
	for (const pin of pins) await d.removeImageTag(pin.tag).catch(() => {});
}
