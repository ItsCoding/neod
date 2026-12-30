import type { BoxId, BoxView } from "@neo/shared";
import { colourMark } from "./colour";
import "./box-chip.css";

/** One computer of the switch. `mark`: the word on its chip while it does not answer as usual ("offline"). */
export interface BoxChoice {
	box: BoxId;
	name: string;
	color: BoxView["color"];
	mark: string | null;
}

/** The switch between this server and the boxes: the chips the other apps filter by box with, one of them always pressed. */
export function BoxSwitch({
	boxes,
	box,
	onChoose,
}: {
	boxes: readonly BoxChoice[];
	box: BoxId;
	onChoose: (box: BoxId) => void;
}) {
	return (
		// biome-ignore lint/a11y/useSemanticElements: a div group avoids fieldset's default styling
		<div className="chips bx-switch" role="group" aria-label="Box">
			{boxes.map((b) => (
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
					<span className="bx-switch-name">{b.name}</span>
					{b.mark ? <em>{b.mark}</em> : null}
				</button>
			))}
		</div>
	);
}
