import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { NEO_WORKER_IMAGES } from "@neo/shared";

// The workers' images (the iCloud and the Takeout worker) that an installed release runs by (`<release>/app/<worker>/IMAGE_ID`,
// written by the installer, stage 72): neo's own image cleanup leaves them alone, also those from before the images carried a label.

const ID = /^sha256:[0-9a-f]{64}$/;

/** The IDs that the releases below `releasesDir` (`/opt/neo/releases`) recorded, for every worker. */
export async function pinnedWorkerImages(
	releasesDir: string,
): Promise<string[]> {
	const out = new Set<string>();
	for (const release of await readdir(releasesDir).catch(
		() => [] as string[],
	)) {
		for (const worker of NEO_WORKER_IMAGES) {
			const id = (
				await readFile(
					join(releasesDir, release, "app", worker.folder, "IMAGE_ID"),
					"utf8",
				).catch(() => "")
			).trim();
			if (ID.test(id)) out.add(id);
		}
	}
	return [...out];
}

/** The pinned IDs, and the images that carry a `kept-` name of ours (the installer names an image that a newer build took the tag from). */
export const keptWorkerImages = async (
	releasesDir: string,
	images: readonly { id: string; repoTags: readonly string[] }[],
): Promise<string[]> => [
	...new Set([
		...(await pinnedWorkerImages(releasesDir)),
		...images
			.filter((i) =>
				i.repoTags.some((t) =>
					NEO_WORKER_IMAGES.some((w) => w.keptTag.test(t)),
				),
			)
			.map((i) => i.id),
	]),
];
