import type { FocusEvent } from "react";
import { Banner } from "./banner";
import { Button } from "./button";

/**
 * True where the focus leaves a field for the button that loads the new values: a field that saves when it is left does not
 * save then, as that button gives up what was typed.
 */
export const goesToLoad = (event: FocusEvent): boolean =>
	(event.relatedTarget as HTMLElement | null)?.dataset.loadsNew !== undefined;

/** Above the buttons of a form that holds typed values while the server holds new ones (`lib/use-following.ts`). */
export function ChangedMeanwhile({
	show,
	onLoad,
}: {
	show: boolean;
	onLoad: () => void;
}) {
	if (!show) return null;
	return (
		<Banner
			kind="warn"
			title="Changed meanwhile"
			action={
				<Button
					size="sm"
					type="button"
					data-loads-new=""
					// a press leaves the focus where it is, so no field is left (and saved) on the way here
					onMouseDown={(event) => event.preventDefault()}
					onClick={onLoad}
				>
					Load the new values
				</Button>
			}
		>
			What you typed is still here. Saving writes it over what changed.
		</Banner>
	);
}
