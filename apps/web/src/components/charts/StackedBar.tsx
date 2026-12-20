import { useLayoutEffect, useRef } from "react";
import { chartBoxProps, placeTip, useActiveIndex, useWidth } from "./shared";

export type StackPart = { label?: string; value: number; color?: string };
export type StackRow = { label: string; parts: StackPart[] };

const SHADES = [
	"var(--accent)",
	"rgba(var(--accent-rgb),.6)",
	"rgba(var(--accent-rgb),.34)",
	"var(--fg-3)",
];

/**
 * Vertical (stacked) bar chart in the click dummy's look. Hover or arrow keys pick a bar; the box is
 * keyboard focusable. `plain` rows (one part, no part labels) show only the value in the tooltip.
 */
export function StackedBar({
	data,
	max,
	height = 120,
	unit = "",
	ariaLabel,
	plain,
}: {
	data: StackRow[];
	max?: number;
	height?: number;
	unit?: string;
	ariaLabel: string;
	plain?: boolean;
}) {
	const [box, W] = useWidth<HTMLDivElement>();
	const tip = useRef<HTMLDivElement>(null);
	const pad = { l: 28, r: 4, t: 8, b: 18 };
	const x0 = pad.l;
	const x1 = W - pad.r;
	const yt = pad.t;
	const yb = height - pad.b;
	const total = (r: StackRow) => r.parts.reduce((a, p) => a + p.value, 0);
	const top = max ?? Math.max(...data.map(total)) * 1.15;
	const slot = (x1 - x0) / data.length;
	const bw = Math.max(4, Math.min(28, slot * 0.58));
	const yAt = (v: number) => yb - ((yb - yt) * v) / top;
	const centre = (i: number) => x0 + slot * i + slot / 2;

	const [active, boxProps] = useActiveIndex(
		data.length,
		(cx, rect) => Math.floor((cx - rect.left - x0) / slot),
		() => data.length - 1,
	);
	const current = active === null ? undefined : data[active];
	useLayoutEffect(() => {
		if (active !== null) placeTip(tip.current, centre(active), W);
	});

	return (
		<div
			ref={box}
			className="chart chart-bars"
			style={{ height }}
			{...chartBoxProps(ariaLabel)}
			{...boxProps}
		>
			<svg
				width={W}
				height={height}
				viewBox={`0 0 ${W} ${height}`}
				aria-hidden="true"
			>
				{[0.5, 1].map((f) => {
					const v = top * f;
					return (
						<g key={f}>
							<line className="ch-gl" x1={x0} x2={x1} y1={yAt(v)} y2={yAt(v)} />
							<text
								className="ch-yt"
								x={x0 - 5}
								y={yAt(v) + 3}
								textAnchor="end"
							>
								{v >= 10 ? Math.round(v) : v.toFixed(1)}
							</text>
						</g>
					);
				})}
				<line className="ch-gb" x1={x0} x2={x1} y1={yb} y2={yb} />
				{data.map((row, i) => {
					let acc = 0;
					return (
						<g key={row.label}>
							{row.parts.map((p, k) => {
								const y1 = yAt(acc + p.value);
								const y0 = yAt(acc);
								acc += p.value;
								return (
									<rect
										key={p.label ?? k}
										className={
											active !== null && active !== i ? "ch-bar dim" : "ch-bar"
										}
										x={centre(i) - bw / 2}
										y={y1}
										width={bw}
										height={Math.max(
											1,
											y0 - y1 - (row.parts.length > 1 ? 1 : 0),
										)}
										rx={2}
										fill={p.color ?? (plain ? "var(--accent)" : SHADES[k % 4])}
									/>
								);
							})}
							{data.length <= 14 || i % 2 === 0 ? (
								<text
									className="ch-yt"
									x={centre(i)}
									y={height - 4}
									textAnchor="middle"
								>
									{row.label}
								</text>
							) : null}
						</g>
					);
				})}
			</svg>
			{current ? (
				<div className="ch-tip" role="status" ref={tip}>
					<span className="t">{current.label}</span>
					{plain ? (
						<div className="r">
							<b>
								{total(current)}
								{unit}
							</b>
						</div>
					) : (
						current.parts.map((p, k) => (
							<div className="r" key={p.label ?? k}>
								<span>{p.label}</span>
								<b>
									{p.value}
									{unit}
								</b>
							</div>
						))
					)}
				</div>
			) : null}
		</div>
	);
}

/** Single-value bars (a stacked bar with one part per row). */
export function Bars({
	data,
	...rest
}: Omit<Parameters<typeof StackedBar>[0], "data" | "plain"> & {
	data: { label: string; value: number; color?: string }[];
}) {
	return (
		<StackedBar
			plain
			data={data.map((d) => ({
				label: d.label,
				parts: [{ value: d.value, color: d.color }],
			}))}
			{...rest}
		/>
	);
}
