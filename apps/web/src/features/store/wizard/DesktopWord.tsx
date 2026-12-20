import { Checkbox } from "@/components/ui/fields";
import { needsDesktopWord } from "./state";
import { DESKTOP_WORD } from "./validate";
import type { StepProps } from "./Wizard";

/** The box a desktop with no login of its own waits for, when an address would let anyone in. The same on the address step and the review. */
export function DesktopWord({ ctx, state, update }: StepProps) {
	if (!needsDesktopWord(state, ctx.app)) return null;
	return (
		<div className="sto-group sto-risk">
			<div className="sto-cell">
				<Checkbox
					label={DESKTOP_WORD}
					checked={state.desktopAcknowledged}
					onChange={(event) =>
						update((s) => ({ ...s, desktopAcknowledged: event.target.checked }))
					}
				/>
			</div>
		</div>
	);
}
