import type { FlowQueryResult, NetflowsStatus } from "@neo/shared";
import { type Filters, RANGE_LABEL } from "./filters";
import { fmtBytes, fmtCount, fmtWindow } from "./format";
import { Group } from "./Group";

/** `1.23 GB` as a number with a small unit, like the mock. */
function Value({ bytes }: { bytes: number }) {
	const [n, unit] = fmtBytes(bytes).split(" ");
	return (
		<span className="v">
			{n}
			<small>{unit}</small>
		</span>
	);
}

/** Received, sent, destinations, new today, lossy windows. A tile reads "Off" when the kernel does not count bytes. */
export function KpiTiles({
	result,
	status,
	filters,
	onShowLossy,
}: {
	result: FlowQueryResult;
	status: NetflowsStatus;
	filters: Filters;
	onShowLossy: () => void;
}) {
	const k = result.kpis;
	const bytesOff = !status.prereq.acct;
	const when =
		filters.range === "live"
			? "last 5 minutes"
			: `in ${RANGE_LABEL[filters.range]}`;
	const countries = new Set(
		result.globe.points.map((p) => p.country).filter((c) => c),
	).size;
	const connections = result.rows.reduce((n, r) => n + r.connections, 0);
	const latest = status.lastLossy.at(-1);
	return (
		<Group className="nf-kpis" label="Totals">
			<div className={`nf-kpi rx${bytesOff ? " is-off" : ""}`}>
				<span className="l">Received ↓</span>
				{bytesOff ? (
					<>
						<span className="v">Off</span>
						<span className="s">Byte counts are off</span>
					</>
				) : (
					<>
						<Value bytes={k.bytesIn} />
						<span className="s">{when}</span>
					</>
				)}
			</div>
			<div className={`nf-kpi tx${bytesOff ? " is-off" : ""}`}>
				<span className="l">Sent ↑</span>
				{bytesOff ? (
					<>
						<span className="v">Off</span>
						<span className="s">Byte counts are off</span>
					</>
				) : (
					<>
						<Value bytes={k.bytesOut} />
						<span className="s">{when}</span>
					</>
				)}
			</div>
			<div className="nf-kpi">
				<span className="l">Destinations</span>
				<span className="v">{k.destinations}</span>
				<span className="s">
					{countries} {countries === 1 ? "country" : "countries"} ·{" "}
					{fmtCount(connections)} connections
				</span>
			</div>
			<div className={`nf-kpi${k.newToday ? " warn" : ""}`}>
				<span className="l">New today</span>
				<span className="v">{k.newToday}</span>
				<span className="s">
					{k.newToday ? "never contacted before" : "nothing new"}
				</span>
			</div>
			<button
				type="button"
				className={`nf-kpi${k.lossyWindows ? " warn" : ""}`}
				onClick={onShowLossy}
			>
				<span className="l">Lossy windows</span>
				<span className="v">{k.lossyWindows}</span>
				<span className="s">
					{k.lossyWindows && latest
						? `latest ${fmtWindow(latest.from, latest.to)}`
						: "no gaps"}
				</span>
			</button>
		</Group>
	);
}
