import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { formatBytes } from "@/lib/format";
import type { PendingShare } from "./share-intake";

const PREVIEW_CHARS = 200;

/**
 * "Keep 3 shared items in Drop?" Something on this device (the OS share menu) or any web page posted to /drop/share; nothing
 * of it is uploaded before the owner says Keep. Closing the card is Discard.
 */
export function ShareConfirm({
	share,
	busy,
	onKeep,
	onDiscard,
}: {
	share: PendingShare;
	busy: boolean;
	onKeep: () => void;
	onDiscard: () => void;
}) {
	const { plan, count } = share;
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onDiscard();
			}}
			title={`Keep ${count} shared ${count === 1 ? "item" : "items"} in Drop?`}
			subtitle="Only keep what you meant to send to neod."
			icon="inbox"
			size="md"
			phone="full"
			footer={
				<>
					<Button onClick={onDiscard} disabled={busy}>
						Discard
					</Button>
					<Button
						variant="primary"
						onClick={onKeep}
						loading={busy}
						disabled={busy}
					>
						Keep
					</Button>
				</>
			}
		>
			<ul className="drp-share">
				{plan.sources.map((source, index) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: a fixed list in which two files may share a name
					<li key={`${index}-${source.name}`}>
						<b>{source.name}</b>
						<span className="muted">
							{source.kind === "folder" ? "" : formatBytes(source.blob.size)}
						</span>
					</li>
				))}
				{plan.text ? (
					<li>
						<b>Text</b>
						<span className="drp-share-text">
							{plan.text.length > PREVIEW_CHARS
								? `${plan.text.slice(0, PREVIEW_CHARS)}…`
								: plan.text}
						</span>
					</li>
				) : null}
			</ul>
		</Dialog>
	);
}
