import type { BackupItemView } from "@neo/shared";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/empty";
import { errorText } from "@/features/settings/format";
import { useItem } from "../queries";
import { runBlock, useGate } from "../shell/BackupsFrame";
import { useItemDialogs } from "../shell/dialogs";
import { formatBytes, timeAgo, useZone, whenWords } from "../shell/format";
import { itemHref } from "../shell/nav";
import { StateBadge } from "../shell/parts";

/** What the summary says about the newest backup of an item, in one line. */
export function newestLine(item: BackupItemView): string {
	if (item.running) return "Backing up now";
	if (!item.newest) return "No backup yet";
	return `${timeAgo(item.newest.at)} · ${formatBytes(item.newest.bytes)}`;
}

/**
 * The backup of one item as a short card for the places that are not the Backups app (a machine's Backups tab, a stack's
 * Storage tab): its state, the newest backup, Back up now and a link into the item page, where everything else lives.
 */
export function ItemSummary({
	itemId,
	label,
}: {
	itemId: string;
	/** The place it sits in ("this machine", "this stack"), for the words of the card. */
	label: string;
}) {
	const item = useItem(itemId);
	const gate = useGate();
	const zone = useZone();
	const dialogs = useItemDialogs(item.data ? [item.data] : []);
	if (item.isPending) return <Skeleton kind="rows" lines={2} />;
	if (item.isError)
		return (
			<Banner kind="error" title="Could not load the backups of this item">
				{errorText(item.error)}
			</Banner>
		);
	const data = item.data;
	const reason = gate.blocker ?? runBlock(gate, data.kind, data.target);
	return (
		<Card className="bk-sum" aria-label={`Backups of ${label}`}>
			<div className="row g12 wrap-f" style={{ padding: 16 }}>
				<div className="grow stack-4">
					<span className="row g8">
						<StateBadge state={data.state} />
						<b>{newestLine(data)}</b>
					</span>
					<span className="dim t12">
						{data.nextRunAt && data.enabled
							? `Next backup ${whenWords(data.nextRunAt, Date.now(), zone)}`
							: data.enabled
								? "Scheduled"
								: "Switched off"}
					</span>
				</div>
				<span className="row g8">
					<Button
						variant="primary"
						icon="hard-drive"
						disabled={data.running}
						{...(reason ? { disabledReason: reason } : {})}
						onClick={() => dialogs.open({ kind: "run", itemId })}
					>
						Back up now
					</Button>
					<NavLink className="btn" href={itemHref(itemId)}>
						Open in Backups
					</NavLink>
				</span>
			</div>
			{dialogs.element}
		</Card>
	);
}
