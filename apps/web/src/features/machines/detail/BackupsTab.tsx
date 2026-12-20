import type { MachineDetail } from "@neo/shared";
import { machineItemId } from "@neo/shared";
import { SectionHead } from "@/components/ui/page-header";
import { ItemSummary } from "@/features/backups/summary/ItemSummary";

/**
 * The Backups tab of a machine: a summary of its backup (state, newest, Back up now) and the way into the Backups app, where the
 * schedule, the backups, Verify and Restore live.
 */
export function BackupsTab({ m }: { m: MachineDetail }) {
	return (
		<div className="stack-24">
			<section aria-label="Backups">
				<SectionHead title="Backups" />
				<ItemSummary itemId={machineItemId(m.id)} label={m.name} />
			</section>
		</div>
	);
}
