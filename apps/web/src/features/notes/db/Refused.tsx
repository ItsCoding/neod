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
