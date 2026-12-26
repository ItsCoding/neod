import { useNavigate } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { SectionHead } from "@/components/ui/page-header";
import { useViewLevel } from "@/features/access/FullAccessOnly";
import { SETUP_HREF } from "../checklist/ChecklistCard";
import { useChecklistChange } from "../checklist/use-checklist";

/**
 * Settings > Advanced: Run setup again. It shows "Finish setting up" once more, with nothing skipped or hidden, and goes
 * there. Nothing of the server's first setup (the account, its token) has a part in it.
 */
export function RunSetupCard() {
	const navigate = useNavigate();
	const change = useChecklistChange();
	if (useViewLevel("settings")) return null;
	const run = () =>
		change.mutate(
			{ restart: true },
			// after the answer is in the cache: the page would leave a list it still thinks hidden
			{ onSuccess: () => void navigate({ to: SETUP_HREF }) },
		);
	return (
		<section aria-label="Run setup again">
			<SectionHead
				title="Run setup again"
				desc="Walk through the first-run steps again. Nothing changes if you leave everything as it is."
			/>
			<div className="adv-actions">
				<Button icon="rocket" loading={change.isPending} onClick={run}>
					Run setup again
				</Button>
			</div>
		</section>
	);
}
