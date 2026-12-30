import { stat } from "node:fs/promises";
import type { VmDriver } from "@neo/host";
import { ImageFormat } from "@neo/shared";
import { z } from "zod";
import { guessKind } from "../iso/library.js";
import { formatFromName, readImageHead } from "./heads.js";

/** What a job tells the server about a disk image it put into a library: the server keeps it (`images/records.ts`). */
export const CheckedImage = z.object({
	/** Null for a compressed one whose name does not say what is in it. */
	format: ImageFormat.nullable(),
	/** An `.xz`: it is checked when it is used, after unpacking. */
	compressed: z.boolean(),
	virtualBytes: z.number().int().positive().nullable(),
	fileBytes: z.number().int().nonnegative(),
	/** How libvirt describes the file right after: what was found counts only while it still does. */
	seen: z.object({
		bytes: z.number().int().nonnegative(),
		mtime: z.number().int().nullable(),
	}),
});
export type CheckedImage = z.infer<typeof CheckedImage>;

/**
 * Looks at a staged file before it becomes an image of the library called `name`: a disk image that names other files, is not what its
 * name says, or cannot be trusted throws INVALID and never gets there. Null for a file that is no disk image by its name (an ISO).
 */
export async function checkStagedImage(
	file: string,
	name: string,
): Promise<Omit<CheckedImage, "seen"> | null> {
	if (guessKind(name) !== "disk-image") return null;
	const fileBytes = (await stat(file)).size;
	if (/\.xz$/i.test(name))
		return {
			format: formatFromName(name),
			compressed: true,
			virtualBytes: null,
			fileBytes,
		};
	const head = await readImageHead(file, name);
	return { ...head, compressed: false, fileBytes };
}

/** What the volume of a checked image looks like now, or null when libvirt cannot say it (the image then counts as not checked). */
export async function seenImage(
	vm: Pick<VmDriver, "volumes">,
	name: string,
	checked: Omit<CheckedImage, "seen"> | null,
): Promise<CheckedImage | null> {
	if (!checked) return null;
	const volume = await vm.volumes("neo-iso").then(
		(all) => all.find((v) => v.name === name),
		() => undefined,
	);
	return volume
		? {
				...checked,
				seen: { bytes: volume.capacityBytes, mtime: volume.mtime },
			}
		: null;
}
