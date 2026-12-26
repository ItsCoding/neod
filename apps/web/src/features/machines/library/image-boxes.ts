import type { IsoImage } from "@neo/shared";

// One library over the boxes: the same name may lie on several, so an image is told apart by its box too.

/** The box whose library holds an image. */
export const boxOfImage = (image: Pick<IsoImage, "box">): string =>
	image.box ?? "local";

export const imageKey = (image: IsoImage): string =>
	`${boxOfImage(image)}/${image.pool}/${image.name}`;

/** A file that is all there: not being copied, and not left over from a copy that broke off. */
export const isWhole = (
	image: Pick<IsoImage, "copying" | "incomplete">,
): boolean => !image.copying && !image.incomplete;

/** " · being copied", or what else keeps an image from being used; empty for a whole one. */
export const copyNote = (
	image: Pick<IsoImage, "copying" | "incomplete">,
): string =>
	image.copying
		? " · being copied"
		: image.incomplete
			? " · copy did not finish"
			: "";
