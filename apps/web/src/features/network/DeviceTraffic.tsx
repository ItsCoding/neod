import type { FlowRow, LanDevice } from "@neo/shared";
import { NavLink } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/empty";
import { DEFAULT_FILTERS, toQueryInput } from "./traffic/filters";
import { fmtBytes } from "./traffic/format";
import {
	useFlowQuery,
	useFlowSeries,
	useNetflowsStatus,
} from "./traffic/queries";
import { slotSeries, sparkPath } from "./traffic/spark";

const TOP_ROWS = 5;
const W = 400;
const H = 56;

const total = (r: FlowRow) => r.bytesIn + r.bytesOut;

function Sparkline({ row, now }: { row: FlowRow; now: number }) {
	const series = useFlowSeries(row, "24h", true);
	if (!series.data) return null;
	const slots = slotSeries(series.data, "24h", now);
	const sum = slots.bytesIn.map((v, i) => v + (slots.bytesOut[i] ?? 0));
	const max = Math.max(...sum, 1);
	return (
		<svg
			className="net-spark"
			viewBox={`0 0 ${W} ${H}`}
			preserveAspectRatio="none"
			role="img"
			aria-label="Traffic of the busiest flow over the last 24 hours"
		>
			<path d={sparkPath(sum, max, W, H, true)} className="net-spark-area" />
			<path d={sparkPath(sum, max, W, H)} className="net-spark-line" />
		</svg>
	);
}

/** What neo's own flows with this device (by its IPv4 address) moved in the last 24 hours. */
function Flows({ ip }: { ip: string }) {
	// the search finds the address inside other addresses too: only the rows of exactly this peer count
	const query = useFlowQuery(
		{
			...toQueryInput({ ...DEFAULT_FILTERS, range: "24h", q: ip }),
			pageSize: 50,
		},
		true,
	);
	const rows = (query.data?.rows ?? [])
		.filter((r) => r.peerIp === ip)
		.sort((a, b) => total(b) - total(a));
	const received = rows.reduce((n, r) => n + r.bytesIn, 0);
	const sent = rows.reduce((n, r) => n + r.bytesOut, 0);
	const top = rows[0];
	return (
		<Card
			title="Traffic"
			subtitle="Flows between this device and neod, last 24 hours"
			actions={
				<Button asChild variant="link" size="sm">
					<NavLink href={`/network/traffic?q=${encodeURIComponent(ip)}`}>
						Open in Traffic
					</NavLink>
				</Button>
			}
		>
			{query.isError ? (
				<p className="muted t13">The traffic could not be read.</p>
			) : !query.data ? (
				<Skeleton lines={2} />
			) : rows.length === 0 ? (
				<p className="muted t13">No traffic with neod in the last 24 hours.</p>
			) : (
				<div className="stack-12">
					<p className="t13">
						<span className="net-bytes">Received {fmtBytes(received)}</span>
						{" · "}
						<span className="net-bytes">Sent {fmtBytes(sent)}</span>
					</p>
					{top ? <Sparkline row={top} now={Date.now()} /> : null}
					<ul className="net-flows">
						{rows.slice(0, TOP_ROWS).map((r) => (
							<li
								key={`${r.owner}|${r.direction}|${r.proto}|${r.port}|${r.scope}`}
							>
								<span>{r.ownerLabel}</span>
								<span className="muted mono">
									{r.proto}/{r.port}
								</span>
								<span className="net-flow-b">{fmtBytes(total(r))}</span>
							</li>
						))}
					</ul>
				</div>
			)}
		</Card>
	);
}

/** Hidden while Traffic is off, and for a device that has no IPv4 address (the flows are keyed by it). */
export function DeviceTraffic({ device }: { device: LanDevice }) {
	const status = useNetflowsStatus();
	if (!status.data?.enabled || device.ipv4 === null) return null;
	return <Flows ip={device.ipv4} />;
}
