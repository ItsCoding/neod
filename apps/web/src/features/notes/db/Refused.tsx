// Why typed text is not taken, at its field, with the way to give it up.
import { Button } from "@/components/ui/button";
import { useIsDesktop } from "@/lib/hooks";

export function Refused({
	problem,
	onDiscard,
}: {
	problem: string;
	onDiscard(): void;
}) {
	// A phone has no Escape key: the button is the way there.
	const desktop = useIsDesktop();
	return (
		<div className="db-refused">
			<p className="err" role="alert">
				{desktop ? `${problem} Escape to discard.` : problem}
			</p>
			<Button onClick={onDiscard} size="sm">
				Discard
			</Button>
		</div>
	);
}

/** Under a field that holds what was typed earlier and never saved. `now`: what was saved there meanwhile. */
export function NotSaved({
	now,
	onSave,
	onDiscard,
}: {
	now?: string | null;
	/** For a field without its own Save button. */
	onSave?(): void;
	onDiscard(): void;
}) {
	return (
		<div className="db-refused">
			<p className="dim" role="status">
				{now === undefined || now === null
					? "Not saved yet."
					: `Not saved yet. Now: ${now === "" ? "empty" : now}.`}
			</p>
			{onSave ? (
				<Button onClick={onSave} size="sm" variant="primary">
					Save
				</Button>
			) : null}
			<Button onClick={onDiscard} size="sm">
				Discard
			</Button>
		</div>
	);
}
