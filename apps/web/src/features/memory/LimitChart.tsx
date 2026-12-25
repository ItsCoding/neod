import { LIMIT_WINDOW_MS, type MemoryLimit } from "@neo/shared";
import { useId, useRef } from "react";
import { placeTip, useActiveIndex, useWidth } from "@/components/charts/shared";
import { calendarDay, calendarWords } from "@/lib/format";
import { clockText } from "./timeline-model";
import { sentence, stamp, WINDOW_NAMES } from "./usage-model";

// The percentage of one window over its time: what was reported as a line, the forecast dashed, times nothing is known of
// hatched. Every number of it is also in the table beside it.

const HOUR = 3_600_000;
const STEPS = 100;

export interface Gap {
	from: number;
	to: number;
}

/** What the chart and its table are made of. */
function series(limit: MemoryLimit, gaps: readonly Gap[], now: number) {
	const length = LIMIT_WINDOW_MS[limit.window as "five_hour" | "seven_day"];
	const end = limit.resetsAt ?? limit.asOf;
	const start = end - length;
	const past = end <= now;
	const points = [
		{ at: start, percent: 0 },
		...limit.samples.filter((s) => s.at >= start && s.at <= end),
	];
	const last = points[points.length - 1] ?? { at: start, percent: 0 };
	// only what lies after the last reading can be unheard: before it, a computer has reported since
	const unknown = gaps
		.map((g) => ({
			from: Math.max(g.from, start, last.at),
			to: Math.min(g.to, end, now),
		}))
		.filter((g) => g.to - g.from > HOUR / 4);
	const f = limit.forecast;
	const castEnd = f ? Math.min(f.hitsAt ?? f.resetsAt, end) : null;
	return { start, end, past, points, last, unknown, f, castEnd };
}

export function limitRows(
	limit: MemoryLimit,
	gaps: readonly Gap[],
	now: number,
): [number, string, string][] {
	const s = series(limit, gaps, now);
	const rows: [number, string, string][] = s.points.map((p, i) => [
		p.at,
		`${Math.round(p.percent)} %`,
		i === 0 ? "Window starts" : "Reported",
	]);
	for (const gap of s.unknown) rows.push([gap.from, "—", "No data from here"]);
	if (s.f?.hitsAt) rows.push([s.f.hitsAt, "100 %", "Forecast (estimate)"]);
	if (s.past)
		rows.push([
			s.end,
			`${Math.round(s.last.percent)} %`,
			"Reset. This is where the window ended",
		]);
	else
		rows.push([
			s.end,
			s.f ? `≈ ${Math.round(Math.min(100, s.f.projected))} %` : "—",
			"Reset",
		]);
	return rows;
}

export function LimitChart({
	limit,
	gaps,
	now,
	narrow,
}: {
	limit: MemoryLimit;
	gaps: readonly Gap[];
	now: number;
	narrow: boolean;
}) {
	const [box, W] = useWidth<HTMLDivElement>(640);
	const tip = useRef<HTMLDivElement>(null);
	const hatch = useId();
	const s = series(limit, gaps, now);
	const H = narrow ? 210 : 250;
	const left = 34;
	const right = 12;
	// the room the reset time takes at the right end of the top line
	const resetLabel = 112;
	const top = 22;
	const bottom = H - 24;
	const x = (at: number) =>
		left + ((W - left - right) * (at - s.start)) / (s.end - s.start);
	const y = (percent: number) =>
		bottom - ((bottom - top) * Math.min(100, percent)) / 100;
	const n = (v: number) => v.toFixed(1);
	const path = s.points
		.map((p, i) => `${i ? "L" : "M"}${n(x(p.at))} ${n(y(p.percent))}`)
		.join("");

	/** The time `i` steps into the window, and what is known there. */
	const valueAt = (i: number): [number, number | null, string] => {
		const at = s.start + ((s.end - s.start) * i) / STEPS;
		if (s.unknown.some((g) => at > g.from && at <= g.to))
			return [at, null, "no data"];
		if (at <= (s.past ? s.end : Math.max(now, s.last.at))) {
			const before = [...s.points].reverse().find((p) => p.at <= at);
			const percent = (before ?? s.points[0])?.percent ?? 0;
			return [at, percent, `${Math.round(percent)} %`];
		}
		if (!s.f) return [at, null, "not yet"];
		const percent = Math.min(
			100,
			s.f.percent + (s.f.rate * Math.max(0, at - now)) / HOUR,
		);
		return [at, percent, `forecast ≈ ${Math.round(percent)} %`];
	};
	const step = (at: number) =>
		Math.round((STEPS * (at - s.start)) / (s.end - s.start));
	const [active, props] = useActiveIndex(
		STEPS + 1,
		(clientX, rect) =>
			Math.round((STEPS * (clientX - rect.left - left)) / (W - left - right)),
		() => step(Math.min(now, s.end)),
	);
	const shown = active === null ? null : valueAt(active);
	if (shown) queueMicrotask(() => placeTip(tip.current, x(shown[0]), W));

	const ticks: { at: number; label: string }[] = [];
	if (limit.window === "seven_day") {
		const first = new Date(s.start);
		first.setHours(24, 0, 0, 0);
		for (let at = first.getTime(); at < s.end; at += 24 * HOUR)
			ticks.push({
				at,
				label: calendarWords(calendarDay(at), { weekday: "short" }),
			});
	} else
		for (let i = 0; i <= 5; i++) {
			const at = s.start + i * HOUR;
			ticks.push({ at, label: clockText(at) });
		}
	const [, name] = WINDOW_NAMES[limit.window];
	const label = s.past
		? `${name} limit, past window, ended at ${Math.round(s.last.percent)} %. Arrow keys step through the time.`
		: `${name[0]?.toUpperCase()}${name.slice(1)} limit: ${Math.round(limit.percent ?? s.last.percent)} % used. ${sentence(limit, now)} Arrow keys step through the time.`;

	return (
		// biome-ignore lint/a11y/useSemanticElements: a plot that takes the arrow keys, no form field
		<div
			ref={box}
			className="chart us-chart"
			role="group"
			// biome-ignore lint/a11y/noNoninteractiveTabindex: the chart is read with the arrow keys
			tabIndex={0}
			aria-label={label}
			style={{ height: H }}
			{...props}
		>
			<svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
				<defs>
					<pattern
						id={hatch}
						width="6"
						height="6"
						patternUnits="userSpaceOnUse"
						patternTransform="rotate(45)"
					>
						<rect width="1.5" height="6" fill="var(--fg-3)" />
					</pattern>
				</defs>
				{[0, 25, 50, 75, 100].map((p) => (
					<g key={p}>
						<line
							className={
								p === 0 ? "ch-gb" : p === 100 ? "us-limitline" : "ch-gl"
							}
							x1={left}
							x2={W - right}
							y1={y(p)}
							y2={y(p)}
						/>
						<text className="ch-yt" x={left - 6} y={y(p) + 3} textAnchor="end">
							{p}
						</text>
					</g>
				))}
				<text className="us-lbl" x={left + 4} y={y(100) - 6}>
					limit
				</text>
				{ticks.map((t) => (
					<text
						key={t.at}
						className="ch-yt"
						x={x(t.at)}
						y={H - 8}
						textAnchor="middle"
					>
						{t.label}
					</text>
				))}
				{s.points.length > 1 ? (
					<>
						<path
							className="us-area"
							d={`${path}L${n(x(s.last.at))} ${bottom}L${n(x(s.start))} ${bottom}Z`}
						/>
						<path className="us-line" d={path} />
					</>
				) : null}
				{s.unknown.map((g) => (
					<g key={g.from} data-gap="">
						<rect
							className="us-hatchbox"
							x={x(g.from)}
							y={top}
							width={Math.max(0, x(g.to) - x(g.from))}
							height={bottom - top}
							fill={`url(#${hatch})`}
						/>
					</g>
				))}
				{!s.past && s.f && s.castEnd !== null ? (
					<>
						<path
							className="us-cast"
							d={`M${n(x(Math.min(now, s.end)))} ${n(y(s.last.percent))}L${n(x(s.castEnd))} ${n(y(s.f.projected))}`}
						/>
						<circle
							className="us-hit"
							cx={x(s.castEnd)}
							cy={y(s.f.projected)}
							r={s.f.hitsAt ? 5 : 4}
						/>
						<text
							className="us-lbl us-on"
							// on the top line it makes room for the reset time, which stands there too
							x={
								y(s.f.projected) <= top
									? Math.min(x(s.castEnd), W - right - resetLabel)
									: x(s.castEnd)
							}
							y={y(s.f.projected) - 9}
							textAnchor="end"
						>
							{s.f.hitsAt
								? `full ≈ ${stamp(s.f.hitsAt)}`
								: `≈ ${Math.round(Math.min(100, s.f.projected))} % at reset`}
						</text>
					</>
				) : null}
				{!s.past ? (
					<>
						<line
							className="us-now"
							x1={x(Math.min(now, s.end))}
							x2={x(Math.min(now, s.end))}
							y1={top}
							y2={bottom}
						/>
						<text
							className="us-lbl"
							x={x(Math.min(now, s.end)) + 4}
							y={bottom - 6}
						>
							now
						</text>
						<circle
							className="us-dot"
							cx={x(s.last.at)}
							cy={y(s.last.percent)}
							r={4}
						/>
					</>
				) : null}
				{s.unknown.map((g) => (
					<text
						key={g.from}
						className="us-lbl us-on"
						x={(x(g.from) + x(g.to)) / 2}
						y={y(62)}
						textAnchor="middle"
					>
						no data
					</text>
				))}
				{limit.drops.map((drop) => (
					<text
						key={drop.at}
						className="us-lbl"
						x={x(drop.at) + 5}
						y={y(96) + 16}
					>
						reset used
					</text>
				))}
				<text className="us-lbl" x={W - right} y={top - 9} textAnchor="end">
					reset {stamp(s.end)}
				</text>
				{shown ? (
					<>
						<line
							className="ch-guide"
							x1={x(shown[0])}
							x2={x(shown[0])}
							y1={top}
							y2={bottom}
						/>
						{shown[1] === null ? null : (
							<circle
								className="us-dot"
								cx={x(shown[0])}
								cy={y(shown[1])}
								r={4}
							/>
						)}
					</>
				) : null}
			</svg>
			<div className="ch-tip us-tip" role="status" ref={tip} hidden={!shown}>
				{shown ? (
					<>
						<span className="t">{stamp(shown[0])}</span>
						<b>{shown[2]}</b>
					</>
				) : null}
			</div>
		</div>
	);
}
