import type { FlowRow } from "@neo/shared";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import type { Filters } from "./filters";
import { countryName, SOURCE_WHY } from "./format";
import { ownerPage } from "./owners";
import { useFlowSeries } from "./queries";
import { SPARK_CAPTION, slotSeries, sparkPath } from "./spark";

const W = 400;
const H = 84;

/** Where the peer is, in words. */
function where(r: FlowRow): React.ReactNode {
	if (r.scope === "lan") return "This network";
	if (r.scope === "tailscale") return "Your tailnet";
	if (r.scope === "tunnel")
		return "Cloudflare tunnel. Visitor IPs are not recorded";
	if (r.scope !== "internet") return "This host";
	if (!r.country) return "Unknown location";
	return (
		<>
			{countryName(r.country)}
			{r.asOrg ? <span className="nf-dim"> · {r.asOrg}</span> : null}
		</>
	);
}

/** What the name source means for this row; over 90 days an inbound row holds only totals. */
function whyName(r: FlowRow, totals: boolean): string {
	if (totals)
		return "Totals only. History past 7 days keeps inbound as totals per service.";
	if (r.scope === "tunnel")
		return "Hostname Cloudflare forwarded. Visitor IPs are not recorded, only totals per hostname.";
	return SOURCE_WHY[r.nameSource];
}

/** The expanded part of a row: the history, the name and why it is trusted, the IP, the port, the place and the owner's page. */
export function FlowRowDetail({
	row,
	filters,
	now,
	bytesOff,
	totals,
}: {
	row: FlowRow;
	filters: Filters;
	now: number;
	bytesOff: boolean;
	totals: boolean;
}) {
	const series = useFlowSeries(row, filters.range, !bytesOff);
	const page = ownerPage(row.owner, row.ownerLabel);
	const slots = series.data
		? slotSeries(series.data, filters.range, now)
		: null;
	const max = slots ? Math.max(...slots.bytesIn, ...slots.bytesOut, 1) : 1;
	return (
		<div
			className="nf-x-in"
			style={{
				["--dc" as string]:
					row.direction === "in" ? "var(--nf-in)" : "var(--nf-out)",
			}}
		>
			<div>
				<div className="cap">
					<span>{SPARK_CAPTION[filters.range]}</span>
					<span>
						<span className="nf-arr">↓</span>received{" "}
						<span className="nf-arr">↑</span>sent
					</span>
				</div>
				{bytesOff ? (
					<div className="spk-empty">
						No history shown: byte counts are off.
					</div>
				) : slots ? (
					<svg
						className="spk"
						viewBox={`0 0 ${W} ${H}`}
						preserveAspectRatio="none"
						role="img"
						aria-label="Traffic over time"
					>
						<path
							d={sparkPath(slots.bytesIn, max, W, H, true)}
							fill="currentColor"
							opacity=".14"
						/>
						<path
							d={sparkPath(slots.bytesIn, max, W, H)}
							fill="none"
							stroke="currentColor"
							strokeWidth="1.6"
							vectorEffect="non-scaling-stroke"
						/>
						<path
							d={sparkPath(slots.bytesOut, max, W, H)}
							fill="none"
							stroke="var(--fg-3)"
							strokeWidth="1.2"
							strokeDasharray="3 3"
							vectorEffect="non-scaling-stroke"
						/>
					</svg>
				) : (
					<div className="spk-empty" aria-busy={series.isPending}>
						{series.isError
							? "The history cannot be read."
							: "Loading the history"}
					</div>
				)}
			</div>
			<dl>
				<dt>Name</dt>
				<dd>
					<span className="nf-mono">{row.peerName || row.peerIp}</span>
					<div className="nf-dim">{whyName(row, totals)}</div>
				</dd>
				<dt>IP</dt>
				<dd className="m">{row.peerIp || "—"}</dd>
				<dt>Port</dt>
				<dd className="m">
					{row.port}/{row.proto}
				</dd>
				<dt>Where</dt>
				<dd>{where(row)}</dd>
				<dt>Owner</dt>
				<dd>
					{page ? (
						<NavLink href={page.href} className="nf-link">
							{page.text} <Icon name="arrow-up-right" size="xs" />
						</NavLink>
					) : (
						row.ownerLabel
					)}
				</dd>
			</dl>
		</div>
	);
}
