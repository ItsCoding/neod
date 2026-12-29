import type { ActivityBoxView } from "@neo/shared";
import type { BoxChoice } from "@/components/BoxSwitch";

/** Whether neod is updating the box by itself just now. */
export const isUpdating = (box: ActivityBoxView): boolean =>
	box.state === "old" &&
	box.update !== undefined &&
	box.update.step !== "failed" &&
	box.update.step !== "current";

/** The word on a chip whose computer has no live numbers. */
const markOf = (box: ActivityBoxView): string | null => {
	if (box.state === "away") return "offline";
	if (box.state === "old") return isUpdating(box) ? "updating" : "update";
	return null;
};

export const choicesOf = (boxes: readonly ActivityBoxView[]): BoxChoice[] =>
	boxes.map((b) => ({
		box: b.box,
		name: b.name,
		color: b.color,
		mark: markOf(b),
	}));
