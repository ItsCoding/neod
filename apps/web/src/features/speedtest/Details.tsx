import type { BurstResult, SpeedtestRun } from "@neo/shared";
import { Card } from "@/components/ui/card";
import { formatBytes, formatMbps, formatMs } from "./format";
import { type BoxStats, boxStats, setsOf } from "./series";

const W = 220;
const H = 16;
const PAD = 4;

/** A box plot on a linear scale from 0 to `top`: the whisker is min to max, the box q1 to q3, the tick the median. */
function Box({
	stats,
	top,
	label,
	text,
}: {
	stats: BoxStats;
	top: number;
	label: string;
	text: string;
}) {
	const x = (v: number) => PAD + (v / Math.max(top, 1e-9)) * (W - 2 * PAD);
	return (
		<svg
			className="sp-box-svg"
			viewBox={`0 0 ${W} ${H}`}
			role="img"
			aria-label={`${label}: ${text}`}
		>
			<line
				className="sp-box-whisker"
				x1={x(stats.min)}
				x2={x(stats.max)}
				y1={H / 2}
				y2={H / 2}
			/>
			<rect
				className="sp-box-box"
				x={x(stats.q1)}
				y="3"
				width={Math.max(x(stats.q3) - x(stats.q1), 1)}
				height={H - 6}
				rx="2"
			/>
			<line
				className="sp-box-median"
				x1={x(stats.median)}
				x2={x(stats.median)}
				y1="2"
				y2={H - 2}
			/>
		</svg>
	);
}

function BoxRow({
	label,
	values,
	top,
	unit,
	count,
}: {
	label: string;
	values: number[];
	top: number;
	unit: "mbps" | "ms";
	count?: string;
}) {
	const stats = boxStats(values);
	const show = (v: number) =>
		unit === "mbps" ? formatMbps(v * 1e6) : formatMs(v);
	const title = `${label}${count ? ` (${count})` : ""}`;
	return (
		<li className="sp-box">
			<span className="sp-box-label">{title}</span>
			{stats ? (
				<Box
					stats={stats}
					top={top}
					label={title}
					text={`median ${show(stats.median)}, from ${show(stats.min)} to ${show(stats.max)}`}
				/>
			) : (
				<span className="muted t12">No measurement</span>
			)}
			<span className="sp-box-value num">
				{stats ? show(stats.median) : "—"}
			</span>
		</li>
	);
}

function Burst({ label, burst }: { label: string; burst: BurstResult }) {
	return (
		<li className="sp-box">
			<span className="sp-box-label">{label}</span>
			{burst ? (
				<span
					className="sp-burst"
					role="img"
					aria-label={`${label}: received ${burst.received} of ${burst.sent}`}
				>
					<span
						className="sp-burst-fill"
						style={{
							width: `${burst.sent ? (burst.received / burst.sent) * 100 : 0}%`,
						}}
					/>
				</span>
			) : (
				<span className="muted t12">Not measured</span>
			)}
			<span className="sp-box-value num">
				{burst ? `Received ${burst.received} of ${burst.sent}` : "—"}
			</span>
		</li>
	);
}

/**
 * What a run measured in detail, folded away by default: a box plot of the speed of the requests of each size (how many were made
 * of how many planned), the latency probes idle and under load, and the two ping bursts.
 */
export function Details({ run }: { run: SpeedtestRun }) {
	const points = run.points;
	return (
		<Card className="sp-details-card">
			<details className="sp-details">
				<summary>Measurement details</summary>
				{!points ? (
					<p className="muted t13">
						The detailed measurements of this run are no longer kept (they are
						removed after 90 days). The numbers above stay.
					</p>
				) : (
					<DetailsBody points={points} />
				)}
			</details>
		</Card>
	);
}

function DetailsBody({
	points,
}: {
	points: NonNullable<SpeedtestRun["points"]>;
}) {
	const down = setsOf(points, "down");
	const up = setsOf(points, "up");
	const topMbps = Math.max(
		1,
		...down.flatMap((s) => s.values),
		...up.flatMap((s) => s.values),
	);
	const probes = (kind: "idle" | "down" | "up") =>
		points.latency.filter((p) => p.kind === kind).map((p) => p.ms);
	const topMs = Math.max(1, ...points.latency.map((p) => p.ms));
	return (
		<div className="stack-16 sp-details-body">
			{(
				[
					["download", down],
					["upload", up],
				] as const
			).map(([name, sets]) => (
				<div key={name}>
					<h4 className="sp-box-h">
						{name === "download" ? "Download" : "Upload"}
					</h4>
					{sets.length === 0 ? (
						<p className="muted t13">No requests were made.</p>
					) : (
						<ul className="sp-box-list">
							{sets.map((s) => (
								<BoxRow
									key={s.bytes}
									label={`${formatBytes(s.bytes)} ${name} test`}
									count={`${s.values.length}/${s.planned}`}
									values={s.values}
									top={topMbps}
									unit="mbps"
								/>
							))}
						</ul>
					)}
				</div>
			))}
			<div>
				<h4 className="sp-box-h">Latency</h4>
				<ul className="sp-box-list">
					<BoxRow
						label="Unloaded"
						values={probes("idle")}
						top={topMs}
						unit="ms"
					/>
					<BoxRow
						label="During download"
						values={probes("down")}
						top={topMs}
						unit="ms"
					/>
					<BoxRow
						label="During upload"
						values={probes("up")}
						top={topMs}
						unit="ms"
					/>
				</ul>
			</div>
			<div>
				<h4 className="sp-box-h">Packet loss (ICMP)</h4>
				<ul className="sp-box-list">
					<Burst label="Idle" burst={points.bursts.idle} />
					<Burst label="Under load" burst={points.bursts.loaded} />
				</ul>
			</div>
		</div>
	);
}
