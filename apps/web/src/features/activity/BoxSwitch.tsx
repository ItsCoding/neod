import type { ActivityBoxView, BoxId } from "@neo/shared";
import { colourMark } from "@/components/colour";
import "@/components/box-chip.css";
import "./boxes.css";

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

/** The switch between this server and the boxes: the chips the other apps filter by box with, one of them always pressed. */
export function BoxSwitch({
	boxes,
	box,
	onChoose,
}: {
	boxes: readonly ActivityBoxView[];
	box: BoxId;
	onChoose: (box: BoxId) => void;
}) {
	return (
		// biome-ignore lint/a11y/useSemanticElements: a div group avoids fieldset's default styling
		<div className="chips act-boxes" role="group" aria-label="Box">
			{boxes.map((b) => {
				const mark = markOf(b);
				return (
					<button
						key={b.box}
						type="button"
						className="chip"
						aria-pressed={b.box === box}
						title={b.name}
						onClick={() => onChoose(b.box)}
						{...colourMark(b.color)}
					>
						<span className="bx-dot" aria-hidden="true" />
						<span className="act-box-name">{b.name}</span>
						{mark ? <em>{mark}</em> : null}
					</button>
				);
			})}
		</div>
	);
}
