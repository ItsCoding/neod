import type { BoxView } from "@neo/shared";
import { BoxChip } from "@/components/BoxChip";
import { isPlainClick, useGo } from "@/components/shell/nav";
import { addedBoxes, useBoxes } from "@/features/settings/boxes/queries";
import { useFeatures } from "@/lib/features";
import { formatTime } from "@/lib/format";

/** The state of an added box in a few words, for one line. */
function stateWords(box: BoxView): string {
	switch (box.link) {
		case "online":
			return "online";
		case "connecting":
			return "connecting";
		case "offline":
			return `offline since ${formatTime(box.since)}`;
		case "mismatch":
			return "runs another version";
		case "refused":
			return "refused";
	}
}

/**
 * One line under the status of the host: each box that was added, with its colour and state. It shows only when a box has been
 * added; a host without one looks as it always did. It opens Settings, where the boxes are managed.
 */
export function BoxesLine() {
	const go = useGo();
	const on = useFeatures()?.includes("settings") === true;
	const boxes = useBoxes({ enabled: on });
	const added = addedBoxes(boxes.data);
	if (!on || added.length === 0) return null;
	return (
		<ul className="hm-boxes" aria-label="Other computers">
			{added.map((box) => (
				<li key={box.id}>
					<a
						href="/settings/boxes"
						onClick={(event) => {
							if (event.defaultPrevented || !isPlainClick(event)) return;
							event.preventDefault();
							go("/settings/boxes");
						}}
					>
						<BoxChip name={box.name} color={box.color} />
						<span className={box.link === "online" ? undefined : "is-away"}>
							{stateWords(box)}
						</span>
					</a>
				</li>
			))}
		</ul>
	);
}
