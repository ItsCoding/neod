import type { ChangelogReport } from "@neo/shared";
import { dayText, RiskChip, usdText } from "./labels";

/** The reports, newest first: risk chip, title, date and cost. The open one is marked. */
export function ReportList({
	reports,
	selected,
	onSelect,
}: {
	reports: ChangelogReport[];
	selected: string | null;
	onSelect: (id: string) => void;
}) {
	return (
		<ul className="mx-rlist" data-testid="mx-reports">
			{reports.map((r) => (
				<li key={r.id}>
					<button
						type="button"
						className="mx-rrow"
						aria-current={selected === r.id}
						data-testid={`mx-report-${r.id}`}
						onClick={() => onSelect(r.id)}
					>
						<RiskChip risk={r.risk} />
						<span className="rt">
							<b>{r.title}</b>
							<small>
								{dayText(r.createdAt)}
								{r.status === "incomplete"
									? " · incomplete"
									: r.status === "failed"
										? " · failed"
										: ""}
							</small>
						</span>
						<span className="rc">{usdText(r.costMicros)}</span>
					</button>
				</li>
			))}
		</ul>
	);
}
