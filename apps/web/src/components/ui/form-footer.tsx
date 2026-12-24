import clsx from "clsx";
import { useKeepMounted } from "@/lib/window";
import { Button } from "./button";

/**
 * The one save control of a text or number form (design rule 9): sticks to the bottom of the scrolling page while the form is
 * dirty and says how much is unsaved, with "Discard" and "Save". Switches and swatches save at once and do not use it.
 */
export function FormFooter({
	dirtyCount,
	onSave,
	onDiscard,
	saving,
	saveLabel = "Save",
	disabledReason,
}: {
	/** How many fields differ from what is saved; 0 hides the footer's content (the bar stays out of the way). */
	dirtyCount: number;
	onSave: () => void;
	onDiscard: () => void;
	saving?: boolean;
	saveLabel?: string;
	/** Why Save cannot be pressed although something changed (an invalid field). */
	disabledReason?: string;
}) {
	const dirty = dirtyCount > 0;
	useKeepMounted(dirty);
	return (
		<div className={clsx("form-footer", dirty && "is-dirty")}>
			{/* Not a live region: the count changes with every keystroke. */}
			<span className="form-footer-count" aria-live="off">
				{dirty
					? `${dirtyCount} unsaved ${dirtyCount === 1 ? "change" : "changes"}`
					: null}
			</span>
			<Button onClick={onDiscard} disabled={!dirty || saving}>
				Discard
			</Button>
			<Button
				variant="primary"
				onClick={onSave}
				loading={saving}
				disabled={!dirty}
				disabledReason={dirty ? disabledReason : undefined}
			>
				{saveLabel}
			</Button>
		</div>
	);
}
