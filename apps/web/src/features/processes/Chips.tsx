import type { Cells } from "./cells";
import { SHARE_COLORS } from "./marks";
import { chipText } from "./texts";

/** One chip per share a row has something open on. */
export function ShareChips({ chips }: { chips: Cells["chips"] }) {
	return (
		<span className="prc-chips">
			{chips.map((chip) => (
				<span className="prc-chip" key={chip.share}>
					<i className="prc-sq" data-s={chip.color % SHARE_COLORS} />
					{chipText(chip)}
				</span>
			))}
		</span>
	);
}
