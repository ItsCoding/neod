import { useId, useLayoutEffect, useRef } from "react";
import {
	chartBoxProps,
	clamp,
	type Point,
	placeTip,
	smooth,
	useActiveIndex,
	useWidth,
} from "./shared";

export type Series = {
	/** `null` marks a gap (no data); the line breaks there. */
	data: (number | null)[];
	label?: string;
	unit?: string;
	dec?: number;
};

/** Runs of consecutive non-null values as point lists. */
function runs(
	data: (number | null)[],
	x: (i: number) => number,
	y: (v: number) => number,
) {
	const out: Point[][] = [];
	let cur: Point[] = [];
	data.forEach((v, i) => {
		if (v === null) {
			if (cur.length) out.push(cur);
			cur = [];
		} else {
			cur.push([x(i), y(v)]);
		}
	});
	if (cur.length) out.push(cur);
	return out;
}

const head = (pts: Point[]) => pts[0] as Point;
const tail = (pts: Point[]) => pts[pts.length - 1] as Point;

/**
 * The axis labels with their position (index into `xlabels`): a label that repeats the one before it is dropped, and when
 * every label is the same ("now" three times) one label stays, at the end.
 */
function axisLabels(xlabels: string[]): [string, number][] {
	const last = xlabels.length - 1;
	if (last > 0 && xlabels.every((t) => t === xlabels[0]))
		return [[xlabels[last] as string, last]];
	return xlabels.flatMap((t, k): [string, number][] =>
		k > 0 && t === xlabels[k - 1] ? [] : [[t, k]],
	);
}

const fmt = (s: Series, v: number | null) =>
	v === null
		? "no data"
		: (s.dec !== undefined
				? v.toFixed(s.dec)
				: String(Math.round(v * 10) / 10)) + (s.unit ?? "");

/**
 * Area/line chart in the click dummy's look. First series is the accent line with a gradient area,
 * the others are muted lines. Null points draw gaps. The box is keyboard focusable (arrow keys,
 * Home, End step through points; Escape clears) and hover shows a tooltip.
 */
export function TimeSeriesChart({
	series,
	max,
	ticks = [],
	xlabels = [],
	times,
	height = 64,
	ariaLabel,
	spark,
}: {
	series: Series[];
	max: number;
	ticks?: number[];
	/** Up to three axis labels (start, middle, end). */
	xlabels?: string[];
	/** Tooltip time label per point. */
	times?: string[];
	height?: number;
	ariaLabel: string;
	/** Compact, axis-less, non-interactive. */
	spark?: boolean;
}) {
	const [box, W] = useWidth<HTMLDivElement>();
	const tip = useRef<HTMLDivElement>(null);
	const gradient = `cg${useId().replace(/\W/g, "")}`;
	const H = height;
	const x0 = spark ? 2 : 26;
	const x1 = W - (spark ? 4 : 6);
	const yt = spark ? 4 : 5;
	const yb = spark ? H - 3 : H - 17;
	const first = series[0] as Series;
	const n = first.data.length;
	const xAt = (i: number) => x0 + ((x1 - x0) * i) / Math.max(1, n - 1);
	const yAt = (v: number) => yb - ((yb - yt) * Math.min(v, max)) / max;
	const lastValue = (s: Series) => s.data.findLastIndex((v) => v !== null);

	const [active, boxProps] = useActiveIndex(
		n,
		(cx, rect) => Math.round(((cx - rect.left - x0) / (x1 - x0)) * (n - 1)),
		() => Math.max(0, lastValue(first)),
	);
	const px = active === null ? 0 : xAt(active);
	useLayoutEffect(() => {
		if (active !== null) placeTip(tip.current, px, W);
	}, [active, px, W]);

	const lastIdx = lastValue(first);
	const last =
		lastIdx >= 0
			? ([xAt(lastIdx), yAt(first.data[lastIdx] as number)] as Point)
			: null;
	const mid = (x0 + x1) / 2;

	return (
		<div
			ref={box}
			className="chart chart-area"
			style={{ height }}
			{...(spark
				? { role: "img", "aria-label": ariaLabel }
				: { ...chartBoxProps(ariaLabel), ...boxProps })}
		>
			<svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
				<defs>
					<linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
						<stop
							offset="0"
							style={{ stopColor: "var(--accent)", stopOpacity: 0.32 }}
						/>
						<stop
							offset="1"
							style={{ stopColor: "var(--accent)", stopOpacity: 0 }}
						/>
					</linearGradient>
				</defs>
				{ticks.map((t) => (
					<g key={t}>
						<line className="ch-gl" x1={x0} x2={x1} y1={yAt(t)} y2={yAt(t)} />
						{spark ? null : (
							<text
								className="ch-yt"
								x={x0 - 6}
								y={yAt(t) + 3}
								textAnchor="end"
							>
								{t}
							</text>
						)}
					</g>
				))}
				<line className="ch-gb" x1={x0} x2={x1} y1={yb} y2={yb} />
				{spark ? null : (
					<>
						{xlabels.length === 3 ? (
							<line className="ch-gl" x1={mid} x2={mid} y1={yt} y2={yb} />
						) : null}
						{axisLabels(xlabels).map(([t, k]) => (
							<text
								// Keyed by position: two positions may carry the same text ("now" for a span under a second).
								key={k}
								className="ch-yt"
								x={k === 0 ? x0 : k === xlabels.length - 1 ? x1 + 2 : mid}
								y={H - 3}
								textAnchor={
									k === 0
										? "start"
										: k === xlabels.length - 1
											? "end"
											: "middle"
								}
							>
								{t}
							</text>
						))}
					</>
				)}
				{series
					.slice(1)
					.reverse()
					.flatMap((s) =>
						runs(s.data, xAt, yAt).map((pts) =>
							pts.length > 1 ? (
								<path
									key={`${s.label}-${head(pts)[0]}`}
									className="ch-ln2"
									d={smooth(pts)}
								/>
							) : (
								<circle
									key={`${s.label}-${head(pts)[0]}`}
									className="ch-pt2"
									cx={head(pts)[0]}
									cy={head(pts)[1]}
									r={1.5}
								/>
							),
						),
					)}
				{runs(first.data, xAt, yAt).map((pts) =>
					pts.length > 1 ? (
						<g key={head(pts)[0]}>
							<path
								d={`${smooth(pts)}L${tail(pts)[0].toFixed(1)},${yb}L${head(pts)[0].toFixed(1)},${yb}Z`}
								fill={`url(#${gradient})`}
							/>
							<path className="ch-ln" d={smooth(pts)} />
						</g>
					) : (
						<circle
							key={head(pts)[0]}
							className="ch-pt"
							cx={head(pts)[0]}
							cy={head(pts)[1]}
							r={2.6}
						/>
					),
				)}
				{last ? (
					<>
						<circle className="ch-halo" cx={last[0]} cy={last[1]} r={5} />
						<circle className="ch-pt" cx={last[0]} cy={last[1]} r={2.6} />
					</>
				) : null}
				{active !== null && !spark ? (
					<g>
						<line className="ch-guide" x1={px} x2={px} y1={yt} y2={yb} />
						{series.map((s, k) =>
							s.data[active] === null ? null : (
								<g key={s.label ?? k}>
									<circle
										className="ch-halo"
										cx={px}
										cy={yAt(s.data[active] as number)}
										r={5.5}
									/>
									<circle
										className={k ? "ch-pt ch-pt2" : "ch-pt"}
										cx={px}
										cy={yAt(s.data[active] as number)}
										r={3}
									/>
								</g>
							),
						)}
					</g>
				) : null}
			</svg>
			{active !== null && !spark ? (
				<div className="ch-tip" role="status" ref={tip}>
					{times?.[active] ? <span className="t">{times[active]}</span> : null}
					{series.map((s, k) => (
						<div className="r" key={s.label ?? k}>
							{series.length > 1 ? (
								<>
									<i className={k ? "sw sw2" : "sw"} />
									<span>{s.label}</span>
								</>
							) : (
								<i className="sw" />
							)}
							<b>{fmt(s, s.data[clamp(active, 0, n - 1)] ?? null)}</b>
						</div>
					))}
				</div>
			) : null}
		</div>
	);
}
