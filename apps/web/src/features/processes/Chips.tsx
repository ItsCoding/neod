import type { Cells } from "./cells";
import { chipText } from "./texts";

/** How many colours the shares have; the sixth share starts again. */
const COLORS = 5;

/** One chip per share a row has something open on. */
export function ShareChips({ chips }: { chips: Cells["chips"] }) {
	return (
		<span className="prc-chips">
			{chips.map((chip) => (
				<span className="prc-chip" key={chip.share}>
					<i className="prc-sq" data-s={chip.color % COLORS} />
					{chipText(chip)}
				</span>
			))}
		</span>
	);
}
