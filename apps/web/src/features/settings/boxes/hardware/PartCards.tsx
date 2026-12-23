import type { BoxView, HwPart, HwPlan } from "@neo/shared";
import { Icon } from "@/components/icons";
import { Tile } from "@/components/ui/table";
import {
	PART_ICON,
	PART_LABEL,
	PART_ORDER,
	type PartFacts,
	partFacts,
} from "./model";

/**
 * The four parts as cards you can tick (the mock's "What to check"): what the part does on this box in the box's own figures, and
 * about how long it takes. A part that cannot be chosen now is off and says why in the card.
 */
export function PartCards({
	box,
	peer,
	plan,
	chosen,
	onToggle,
}: {
	box: BoxView;
	peer: BoxView | undefined;
	plan: HwPlan | undefined;
	chosen: readonly HwPart[];
	onToggle: (part: HwPart, on: boolean) => void;
}) {
	return (
		<div className="bx-rc2">
			{/* biome-ignore lint/a11y/useSemanticElements: a div group avoids fieldset's default styling */}
			<div className="rcards" role="group" aria-label="Parts to check">
				{PART_ORDER.map((part) => {
					const facts: PartFacts = partFacts(part, { plan, box, peer });
					const off = facts.off !== undefined;
					return (
						<label className="rcard" key={part}>
							<input
								type="checkbox"
								checked={!off && chosen.includes(part)}
								disabled={off}
								onChange={(event) => onToggle(part, event.target.checked)}
							/>
							<Tile icon={PART_ICON[part]} />
							<span>
								<b>{PART_LABEL[part]}</b>
								<span className="d">{facts.off ?? facts.text}</span>
								{off || (part === "disk" && !plan) ? null : (
									<span className="when">about {facts.minutes} min</span>
								)}
							</span>
							<span className="rc-check">
								<Icon name="check" />
							</span>
						</label>
					);
				})}
			</div>
		</div>
	);
}
