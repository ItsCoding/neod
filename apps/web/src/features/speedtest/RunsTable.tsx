import type { SpeedtestStatus, SpeedtestSummary } from "@neo/shared";
import { Badge, type BadgeKind } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { clockText, formatLoss, formatMbps, formatMs } from "./format";

const STATUS: Record<SpeedtestStatus, { label: string; kind: BadgeKind }> = {
	ok: { label: "Ok", kind: "success" },
	partial: { label: "Partial", kind: "warn" },
	failed: { label: "Failed", kind: "error" },
	skipped: { label: "Skipped", kind: "neutral" },
};

const TRIGGER = { schedule: "Scheduled", manual: "Manual" } as const;

/**
 * The runs of the range, newest first. The time of a row is a button (reachable by keyboard) that shows that run above; the
 * error of a run that did not finish is the title of its status.
 */
export function RunsTable({
	runs,
	selectedId,
	onSelect,
}: {
	runs: SpeedtestSummary[];
	selectedId: string | null;
	onSelect: (id: string) => void;
}) {
	const rows = [...runs].sort((a, b) => b.startedAt - a.startedAt);
	return (
		<Card title="Runs" flush>
			<div className="tbl-scroll">
				<table className="tbl sp-runs">
					<thead>
						<tr>
							<th>Time</th>
							<th>Trigger</th>
							<th className="r">Down</th>
							<th className="r">Up</th>
							<th className="r">Latency</th>
							<th className="r">Loss</th>
							<th>Server</th>
							<th>Status</th>
						</tr>
					</thead>
					<tbody>
						{rows.map((r) => (
							<tr
								key={r.id}
								className={r.id === selectedId ? "is-selected" : ""}
							>
								<td>
									<button
										type="button"
										className="sp-run-btn"
										aria-pressed={r.id === selectedId}
										onClick={() => onSelect(r.id)}
									>
										{clockText(r.startedAt)}
									</button>
								</td>
								<td>{TRIGGER[r.trigger]}</td>
								<td className="r num">{formatMbps(r.downBps)}</td>
								<td className="r num">{formatMbps(r.upBps)}</td>
								<td className="r num">{formatMs(r.latencyMs)}</td>
								<td className="r num">{formatLoss(r.loss)}</td>
								<td>{r.colo ?? "—"}</td>
								<td>
									<span title={r.error ?? undefined}>
										<Badge kind={STATUS[r.status].kind}>
											{STATUS[r.status].label}
										</Badge>
									</span>
								</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
		</Card>
	);
}
