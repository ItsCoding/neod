import { Dialog } from "@/components/ui/dialog";
import { useCover } from "@/lib/signed-out";
import { AttentionList, AttentionQuiet } from "./AttentionList";
import { useAttentionState } from "./attention";
import type { Connection } from "./useHostMetrics";
import "./home.css";

/**
 * The list itself in a dialog (a sheet on a phone), behind a counter that stands in for the tile while it is off the Overview:
 * every item with its buttons, so nothing that waits for a decision is out of reach. It stays until the owner closes it.
 */
export function AttentionSheet({
	conn,
	onClose,
}: {
	conn: Connection;
	onClose: () => void;
}) {
	const { items, pending, failed } = useAttentionState();
	const cover = useCover() === "signed-out";
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Needs attention"
			size="lg"
			flush
		>
			<div className="hm-attsheet">
				<AttentionList
					items={cover ? [] : items}
					onFollow={onClose}
					empty={
						<AttentionQuiet pending={pending} failed={failed} conn={conn} />
					}
				/>
			</div>
		</Dialog>
	);
}
