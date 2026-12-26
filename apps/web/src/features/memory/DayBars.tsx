import { useId, useRef } from "react";
import { placeTip, useActiveIndex, useWidth } from "@/components/charts/shared";
import { calendarWords, formatPlainDay } from "@/lib/format";
import { tokensText } from "./timeline-model";
import type { DayBar } from "./usage-model";

// Tokens per day, stacked by computer, project or model. Each series has its own pattern besides its colour; the same
// numbers stand in the table beside it.

const HEIGHT = 210;

export const dayText = (day: string) =>
	formatPlainDay(
		day,
		{ weekday: "short", day: "numeric", month: "short" },
		() =>
			`${calendarWords(day, { weekday: "short" })} ${Number(day.slice(8))} ${calendarWords(day, { month: "short" })}`,
	);

/** The fills of the four series: flat, striped, dotted, barred. */
function Patterns({ id }: { id: string }) {
	return (
		<>
			<pattern id={`${id}1`} width="6" height="6" patternUnits="userSpaceOnUse">
				<rect width="6" height="6" fill="var(--us-s1)" />
			</pattern>
			<pattern
				id={`${id}2`}
				width="5"
				height="5"
				patternUnits="userSpaceOnUse"
				patternTransform="rotate(45)"
			>
				<rect width="5" height="5" fill="var(--us-s2)" />
				<rect width="2" height="5" fill="var(--surface)" />
			</pattern>
			<pattern id={`${id}3`} width="5" height="5" patternUnits="userSpaceOnUse">
				<rect width="5" height="5" fill="var(--us-s3)" />
				<circle cx="2.5" cy="2.5" r="1.3" fill="var(--surface)" />
			</pattern>
			<pattern id={`${id}4`} width="4" height="5" patternUnits="userSpaceOnUse">
				<rect width="4" height="5" fill="var(--us-s4)" />
				<rect width="4" height="1.6" fill="var(--surface)" />
			</pattern>
		</>
	);
}

export function Swatch({ slot }: { slot: number }) {
	const id = useId();
	return (
		<svg className="us-sw" width="12" height="12" aria-hidden="true">
			<defs>
				<Patterns id={id} />
			</defs>
			<rect width="12" height="12" rx="3" fill={`url(#${id}${slot})`} />
		</svg>
	);
}

export function DayBars({
	days,
	names,
	label,
	onPick,
}: {
	days: DayBar[];
	/** What each slot stands for. */
	names: (slot: number) => string;
	label: string;
	/** A day was chosen: it opens in the timeline. */
	onPick: (day: string) => void;
}) {
	const [box, W] = useWidth<HTMLDivElement>(640);
	const tip = useRef<HTMLDivElement>(null);
	const id = useId();
	const gapId = `${id}gap`;
	const left = 34;
	const right = 4;
	const top = 8;
	const bottom = HEIGHT - 34;
	const max = Math.max(...days.map((d) => d.total), 0);
	// a round number above the highest day
	const unit = 10 ** Math.floor(Math.log10(Math.max(max, 1000)));
	const ceiling = Math.ceil(Math.max(max, 1000) / unit) * unit;
	const slot = (W - left - right) / days.length;
	const width = Math.min(24, slot * 0.6);
	const y = (v: number) => bottom - ((bottom - top) * v) / ceiling;
	const centre = (i: number) => left + slot * i + slot / 2;
	const [active, props] = useActiveIndex(
		days.length,
		(clientX, rect) => Math.floor((clientX - rect.left - left) / slot),
		() => days.length - 1,
	);
	const shown = active === null ? undefined : days[active];
	if (active !== null)
		queueMicrotask(() => placeTip(tip.current, centre(active), W));

	return (
		// biome-ignore lint/a11y/useSemanticElements: a plot that takes the arrow keys, no form field
		<div
			ref={box}
			className="chart us-chart"
			role="group"
			// biome-ignore lint/a11y/noNoninteractiveTabindex: the chart is read with the arrow keys
			tabIndex={0}
			aria-label={label}
			style={{ height: HEIGHT }}
			{...props}
			onClick={() => shown && onPick(shown.day)}
			onKeyDown={(event) => {
				if (event.key === "Enter" && shown) onPick(shown.day);
				else props.onKeyDown(event);
			}}
		>
			<svg
				width={W}
				height={HEIGHT}
				viewBox={`0 0 ${W} ${HEIGHT}`}
				aria-hidden="true"
			>
				<defs>
					<Patterns id={id} />
					<pattern
						id={gapId}
						width="6"
						height="6"
						patternUnits="userSpaceOnUse"
						patternTransform="rotate(45)"
					>
						<rect width="1.5" height="6" fill="var(--fg-3)" />
					</pattern>
				</defs>
				{[0, 0.5, 1].map((f) => (
					<g key={f}>
						<line
							className={f ? "ch-gl" : "ch-gb"}
							x1={left}
							x2={W - right}
							y1={y(ceiling * f)}
							y2={y(ceiling * f)}
						/>
						<text
							className="ch-yt"
							x={left - 6}
							y={y(ceiling * f) + 3}
							textAnchor="end"
						>
							{f ? tokensText(ceiling * f).replace(" ", "") : "0"}
						</text>
					</g>
				))}
				{days.map((day, i) => {
					const cx = centre(i);
					let sum = 0;
					return (
						<g key={day.day}>
							{day.missing ? (
								<>
									<rect
										className="us-nodata"
										x={cx - width / 2}
										y={top + 20}
										width={width}
										height={bottom - top - 20}
										rx="4"
										fill={`url(#${gapId})`}
									/>
									<text
										className="us-lbl"
										x={cx}
										y={top + 14}
										textAnchor="middle"
									>
										?
									</text>
								</>
							) : day.total === 0 ? (
								<text
									className="ch-yt"
									x={cx}
									y={bottom - 4}
									textAnchor="middle"
								>
									0
								</text>
							) : null}
							{day.parts.map((part, k) => {
								const from = y(sum);
								sum += part.tokens;
								// a gap of the surface between two series
								const height = Math.max(
									1,
									from - y(sum) - (k < day.parts.length - 1 ? 2 : 0),
								);
								const round =
									k === day.parts.length - 1 ? Math.min(4, height) : 0;
								return (
									<path
										key={part.slot}
										fill={`url(#${id}${part.slot})`}
										d={`M${cx - width / 2} ${from}v${-(height - round)}q0 ${-round} ${round} ${-round}h${width - round * 2}q${round} 0 ${round} ${round}v${height - round}z`}
									/>
								);
							})}
							{days.length <= 7 || i % 2 === (days.length - 1) % 2 ? (
								<>
									<text
										className="ch-yt"
										x={cx}
										y={HEIGHT - 20}
										textAnchor="middle"
									>
										{dayText(day.day).split(" ")[0]}
									</text>
									<text
										className="ch-yt"
										x={cx}
										y={HEIGHT - 8}
										textAnchor="middle"
									>
										{Number(day.day.slice(8))}
									</text>
								</>
							) : null}
						</g>
					);
				})}
				{active === null ? null : (
					<rect
						className="us-pick"
						x={left + slot * active}
						y={top}
						width={slot}
						height={bottom - top}
					/>
				)}
			</svg>
			<div className="ch-tip us-tip" role="status" ref={tip} hidden={!shown}>
				{shown ? (
					<>
						<span className="t">{dayText(shown.day)}</span>
						{shown.missing ? (
							<b>No data: no computer reported</b>
						) : (
							<>
								{shown.parts.map((part) => (
									<span className="r" key={part.slot}>
										<Swatch slot={part.slot} />
										<span>{names(part.slot)}</span>
										<b>{tokensText(part.tokens)}</b>
									</span>
								))}
								<span className="r">
									<span>All</span>
									<b>{tokensText(shown.total)}</b>
								</span>
							</>
						)}
					</>
				) : null}
			</div>
		</div>
	);
}

export function DayTable({
	days,
	slots,
	names,
}: {
	days: DayBar[];
	/** The series that occur, in their order. */
	slots: number[];
	names: (slot: number) => string;
}) {
	return (
		<div className="tbl-scroll">
			<table className="tbl compact">
				<thead>
					<tr>
						<th>Day</th>
						{slots.map((slot) => (
							<th className="r" key={slot}>
								{names(slot)}
							</th>
						))}
						<th className="r">All</th>
					</tr>
				</thead>
				<tbody>
					{[...days].reverse().map((day) => (
						<tr key={day.day}>
							<td className="nowrap">{dayText(day.day)}</td>
							{day.missing ? (
								<td className="dim" colSpan={slots.length + 1}>
									No data: no computer reported
								</td>
							) : (
								<>
									{slots.map((slot) => (
										<td className="r num" key={slot}>
											{tokensText(
												day.parts.find((p) => p.slot === slot)?.tokens ?? 0,
											)}
										</td>
									))}
									<td className="r num">
										<b>{tokensText(day.total)}</b>
									</td>
								</>
							)}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}
