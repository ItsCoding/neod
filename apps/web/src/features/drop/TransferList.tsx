import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { formatBytes } from "@/lib/format";
import { useTransfers } from "./transfers";

/** The uploads that are running, with cancel and try again. */
export function Transfers() {
	const { transfers: all, cancel, dismiss, retry } = useTransfers();
	// (the card on Drop's page shows its own)
	const transfers = all.filter((t) => !t.card);
	if (transfers.length === 0) return null;
	return (
		<ul className="drp-transfers" aria-label="Uploads">
			{transfers.map((t) => (
				<li key={t.id} className="drp-transfer" data-state={t.state}>
					<div className="drp-transfer-head">
						<b>{t.name}</b>
						<span className="muted">
							{t.state === "error"
								? (t.error ?? "Failed")
								: t.state === "done"
									? "Done"
									: `${formatBytes(t.sent)} of ${formatBytes(t.total)}`}
						</span>
						{t.state === "error" && t.retryable ? (
							<Button
								size="sm"
								variant="ghost"
								aria-label={`Try again ${t.name}`}
								onClick={() => void retry(t.id)}
							>
								Try again
							</Button>
						) : null}
						<Button
							size="sm"
							variant="ghost"
							iconOnly
							icon="x"
							aria-label={
								t.state === "uploading"
									? `Cancel ${t.name}`
									: `Dismiss ${t.name}`
							}
							onClick={() =>
								t.state === "uploading" ? cancel(t.id) : dismiss(t.id)
							}
						/>
					</div>
					<Progress
						thin
						value={t.sent}
						max={Math.max(1, t.total)}
						kind={t.state === "error" ? "bad" : undefined}
						ariaLabel={`Upload of ${t.name}`}
					/>
				</li>
			))}
		</ul>
	);
}
