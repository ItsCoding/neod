import type { BandwidthPoint } from "@neo/shared";
import { useId } from "react";
import { formatMbps } from "./format";

const W = 320;
const H = 100;
/** Room for the label of the 90th percentile line above the plot. */
const TOP = 16;
const BOTTOM = 4;

/**
 * Speed of each request of one direction over the run, as a plain SVG area, with a dashed line at the 90th percentile (the
 * run's number). The points of a run in progress are drawn as they arrive.
 */
export function RunCurve({
	points,
	p90,
	dir,
}: {
	points: BandwidthPoint[];
	p90: number | null;
	dir: "down" | "up";
}) {
	const gradient = `sp${useId().replace(/\W/g, "")}`;
	const sorted = points
		.filter((p) => p.dir === dir)
		.sort((a, b) => a.at - b.at);
	const name = dir === "down" ? "Download" : "Upload";
	const top = Math.max(p90 ?? 0, ...sorted.map((p) => p.bps), 1) * 1.1;
	const first = sorted[0]?.at ?? 0;
	const last = sorted[sorted.length - 1]?.at ?? 0;
	const span = Math.max(last - first, 1);
	const x = (at: number) =>
		sorted.length < 2 ? W / 2 : ((at - first) / span) * (W - 8) + 4;
	const y = (bps: number) => TOP + (1 - bps / top) * (H - TOP - BOTTOM);
	const line = sorted.map(
		(p) => `${x(p.at).toFixed(1)},${y(p.bps).toFixed(1)}`,
	);
	const base = H - BOTTOM;
	const area =
		sorted.length >= 2
			? `M${x(first).toFixed(1)},${base} L${line.join(" L")} L${x(last).toFixed(1)},${base} Z`
			: "";
	return (
		<svg
			className={`sp-curve sp-curve-${dir}`}
			viewBox={`0 0 ${W} ${H}`}
			role="img"
			aria-label={`${name} speed of each request${p90 !== null ? `, 90th percentile ${formatMbps(p90)}` : ""}`}
		>
			<defs>
				<linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
					<stop offset="0" stopColor="currentColor" stopOpacity="0.28" />
					<stop offset="1" stopColor="currentColor" stopOpacity="0" />
				</linearGradient>
			</defs>
			<line className="sp-base" x1="0" x2={W} y1={base} y2={base} />
			{area ? <path d={area} fill={`url(#${gradient})`} /> : null}
			{sorted.length >= 2 ? (
				<polyline className="sp-line" points={line.join(" ")} fill="none" />
			) : null}
			{sorted.map((p) => (
				<circle
					key={`${p.at}-${p.bytes}-${p.bps}`}
					className="sp-dot"
					cx={x(p.at)}
					cy={y(p.bps)}
					r="2"
				/>
			))}
			{p90 !== null ? (
				<g>
					<line
						className="sp-p90"
						x1="0"
						x2={W}
						y1={y(p90)}
						y2={y(p90)}
						strokeDasharray="4 3"
					/>
					<text className="sp-p90-label" x="2" y={Math.max(y(p90) - 3, 10)}>
						90th percentile
					</text>
				</g>
			) : null}
		</svg>
	);
}
