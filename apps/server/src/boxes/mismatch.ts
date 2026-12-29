import type { BoxView } from "@neo/shared";

/** What is said of a box that runs another release than this server: its update is on its way, or it has failed. */
export const mismatchWords = (box: Pick<BoxView, "name" | "update">): string =>
	box.update?.step === "failed"
		? `${box.name} runs another release of neod and could not be updated`
		: `${box.name} is being updated`;

/** The same for an action that is refused, with the way out. */
export const mismatchRefusal = (
	box: Pick<BoxView, "name" | "update">,
): string =>
	box.update?.step === "failed"
		? `${mismatchWords(box)}. Open Settings > Boxes and choose Try again`
		: mismatchWords(box);
