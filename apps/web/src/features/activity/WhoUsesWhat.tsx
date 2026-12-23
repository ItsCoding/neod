import type { ActivityRow } from "@neo/shared";
import { useState } from "react";
import { ColourDot } from "@/components/ColourDot";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Empty } from "@/components/ui/empty";
import { Segmented } from "@/components/ui/segmented";
import { MiniBar } from "@/components/ui/table";
import { UsageBar } from "@/components/ui/usage-bar";
import { useMachineColourByName } from "@/features/machines/useMachineColours";
import {
	CONTAINER_IO_NOTE,
	hrefOf,
	KIND_LABEL,
	METRIC_LABEL,
	type Metric,
	metricText,
	metricValue,
} from "./format";

const TOP_SEGMENTS = 6;
const LIST_LIMIT = 12;

/** The owners that add up to the host: stacks, machines, services, and containers that are in no stack. */
export function owners(rows: readonly ActivityRow[]): ActivityRow[] {
	return rows.filter(
		(r) =>
			r.kind === "stack" ||
			r.kind === "vm" ||
			r.kind === "unit" ||
			(r.kind === "container" && !r.stack),
	);
}

/** What the host uses in `metric` that no owner accounts for (never below zero). */
export function unattributed(
	rows: readonly ActivityRow[],
	metric: Metric,
): number {
	const host = rows.find((r) => r.kind === "host");
	if (!host || (metric !== "cpu" && metric !== "memory")) return 0;
	const sum = owners(rows).reduce((a, r) => a + metricValue(r, metric), 0);
	return Math.max(0, metricValue(host, metric) - sum);
}

/**
 * Who uses what: one metric at a time, a stacked bar of the largest owners and a ranked list below it, each name a link to
 * the stack or machine page. CPU and memory add up to the host's own figure, with the rest shown as "Other"; disk and
 * network are sums of what the owners do.
 */
export function WhoUsesWhat({ rows }: { rows: readonly ActivityRow[] }) {
	const [metric, setMetric] = useState<Metric>("cpu");
	const colourOf = useMachineColourByName(rows.some((r) => r.kind === "vm"));
	const ranked = owners(rows)
		.map((row) => ({ row, value: metricValue(row, metric) }))
		.sort((a, b) => b.value - a.value);
	const other = unattributed(rows, metric);
	const host = rows.find((r) => r.kind === "host");
	const total =
		host && (metric === "cpu" || metric === "memory")
			? metricValue(host, metric)
			: ranked.reduce((a, r) => a + r.value, 0);
	const top = ranked.slice(0, TOP_SEGMENTS).filter((r) => r.value > 0);
	const rest =
		ranked.slice(TOP_SEGMENTS).reduce((a, r) => a + r.value, 0) + other;
	const segments = [
		...top.map((r) => ({ label: r.row.name, value: r.value })),
		...(rest > 0 ? [{ label: "Other", value: rest }] : []),
	];
	return (
		<div className="act-who">
			<div className="act-who-head">
				<Segmented
					label="Metric"
					options={(Object.keys(METRIC_LABEL) as Metric[]).map((m) => ({
						value: m,
						label: METRIC_LABEL[m],
					}))}
					value={metric}
					onValueChange={(v) => setMetric(v as Metric)}
				/>
			</div>
			{segments.length === 0 || total <= 0 ? (
				<Empty
					icon="activity"
					title="Nothing measurable yet"
					text="Numbers appear after the second round of sampling (a few seconds with this page open)."
				/>
			) : (
				<>
					<UsageBar
						total={total}
						segments={segments}
						format={(v) => metricText(v, metric)}
					/>
					<ol
						className="act-rank"
						aria-label={`Largest users of ${METRIC_LABEL[metric]}`}
					>
						{ranked.slice(0, LIST_LIMIT).map(({ row, value }) => {
							const href = hrefOf(row);
							return (
								<li key={`${row.kind}:${row.key}`}>
									<span className="act-rank-name">
										{row.kind === "vm" ? (
											<ColourDot color={colourOf(row.name)} />
										) : null}
										{href ? (
											<NavLink href={href}>{row.name}</NavLink>
										) : (
											<span>{row.name}</span>
										)}
										<Badge kind="outline">{KIND_LABEL[row.kind]}</Badge>
									</span>
									<MiniBar
										pct={total > 0 ? (value / total) * 100 : 0}
										label={metricText(value, metric)}
									/>
								</li>
							);
						})}
						{other > 0 ? (
							<li key="other">
								<span className="act-rank-name dim">
									Other (not attributed)
								</span>
								<MiniBar
									pct={total > 0 ? (other / total) * 100 : 0}
									label={metricText(other, metric)}
								/>
							</li>
						) : null}
					</ol>
					{metric === "disk" || metric === "network" ? (
						<p className="dim act-note">{CONTAINER_IO_NOTE}</p>
					) : null}
				</>
			)}
		</div>
	);
}
