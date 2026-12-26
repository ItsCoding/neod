import type { HistoryBar } from "@neo/shared";
import {
	type KeyboardEvent,
	type PointerEvent,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import {
	chartBoxProps,
	clamp,
	placeTip,
	useWidth,
} from "@/components/charts/shared";
import { formatTime, formatWeekdayDate } from "@/lib/format";
import {
	axisLabel,
	axisMax,
	type ChartBar,
	chartBars,
	chartShares,
	stackOf,
	timeLabels,
	type Unit,
} from "./history-chart";
import type { HistoryRange, Span } from "./history-texts";
import { ShareSquare, shareSlot } from "./marks";
import { count, QUIET_BYTES, sizeText } from "./texts";

/**
 * The history's chart (design 5.4): bars stacked by share with the disk as a line. Bytes nobody is named for are hatched,
 * those neod could not look at are dotted, a bar that is mostly not recorded is grey. Drag or tap chooses a time; with
 * the keyboard the arrows move, Shift widens and Enter chooses.
 */

const LEFT = 34;
const RIGHT = 4;
const TOP = 8;
const BOTTOM = 20;

const rate = (value: number, unit: Unit): string =>
	unit === "data"
		? value < QUIET_BYTES
			? "–"
			: `${sizeText(value)}/s`
		: `${value > 0 && value < 1 ? "under 1" : count(Math.round(value))}/min`;

export function HistoryBars({
	bars,
	range,
	unit,
	narrow,
	timeZone,
	chosen,
	onChoose,
	of,
}: {
	/** A second box's chart, by its name: the disk's traffic alone. */
	of?: string | undefined;
	bars: readonly HistoryBar[];
	range: HistoryRange;
	unit: Unit;
	narrow: boolean;
	timeZone?: string;
	chosen: Span | null;
	onChoose: (span: Span | null) => void;
}) {
	const [box, width] = useWidth<HTMLDivElement>();
	const tip = useRef<HTMLDivElement>(null);
	const id = `prc${useId().replace(/\W/g, "")}`;
	/** The bar under the pointer or the keyboard. */
	const [active, setActive] = useState<number | null>(null);
	/** Where a drag, or a choice with Shift, began. */
	const [anchor, setAnchor] = useState<number | null>(null);
	const [dragging, setDragging] = useState(false);

	const shown = chartBars(bars, unit);
	const shares = chartShares(bars);
	const max = axisMax(shown, unit);
	const height = narrow ? 150 : 190;
	const plotW = Math.max(1, width - LEFT - RIGHT);
	const plotH = height - TOP - BOTTOM;
	const start = shown[0]?.from ?? 0;
	const span = Math.max(1, (shown.at(-1)?.to ?? 1) - start);
	const x = (at: number) => LEFT + ((at - start) / span) * plotW;
	const h = (value: number) => (value / max) * plotH;
	const floor = TOP + plotH;
	const last = shown.length - 1;

	const between = (a: number, b: number): Span | null => {
		const from = shown[Math.min(a, b)];
		const to = shown[Math.max(a, b)];
		return from && to ? { from: from.from, to: to.to } : null;
	};
	// what is being chosen shows before it is
	const marked =
		anchor !== null && active !== null ? between(anchor, active) : chosen;

	const barAt = (event: PointerEvent<HTMLElement>): number => {
		const left = event.currentTarget.getBoundingClientRect().left + LEFT;
		const step = (shown[0]?.to ?? 1) - start;
		const at = ((event.clientX - left) / plotW) * span;
		return clamp(Math.floor(at / Math.max(1, step)), 0, last);
	};
	const choose = (a: number, b: number) => {
		const picked = between(a, b);
		if (picked) onChoose(picked);
		setAnchor(null);
	};
	const stop = () => {
		setDragging(false);
		setAnchor(null);
		setActive(null);
	};

	const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
		const at = active ?? last;
		if (event.key === "Enter" || event.key === " ") {
			event.preventDefault();
			choose(anchor ?? at, at);
			return;
		}
		if (event.key === "Escape") {
			// only what is in hand: an Escape with nothing to drop goes on to the window
			if (active === null && anchor === null && !chosen) return;
			event.preventDefault();
			if (anchor === null && chosen) onChoose(null);
			stop();
			return;
		}
		const next =
			event.key === "ArrowLeft"
				? at - 1
				: event.key === "ArrowRight"
					? at + 1
					: event.key === "Home"
						? 0
						: event.key === "End"
							? last
							: null;
		if (next === null) return;
		event.preventDefault();
		setAnchor(event.shiftKey ? (anchor ?? at) : null);
		setActive(clamp(next, 0, last));
	};

	const pointed = active === null ? null : shown[active];
	const tipAt = pointed ? x((pointed.from + pointed.to) / 2) : 0;
	useLayoutEffect(() => {
		if (pointed) placeTip(tip.current, tipAt, width);
	}, [pointed, tipAt, width]);

	// neighbouring grey bars are one stretch
	const gaps: { from: number; to: number }[] = [];
	for (const bar of shown) {
		if (!bar.gap) continue;
		const before = gaps.at(-1);
		if (before?.to === bar.from) before.to = bar.to;
		else gaps.push({ from: bar.from, to: bar.to });
	}
	let disk = "";
	let pen = false;
	for (const bar of shown) {
		if (bar.disk === null) {
			pen = false;
			continue;
		}
		disk += `${pen ? "L" : "M"}${x((bar.from + bar.to) / 2).toFixed(1)},${(floor - h(bar.disk)).toFixed(1)}`;
		pen = true;
	}

	const handlers = {
		onPointerDown: (event: PointerEvent<HTMLElement>) => {
			if (event.button > 0) return;
			// for Escape and the arrows after it; see `onMouseDown`
			event.currentTarget.focus({ preventScroll: true });
			// a drag that leaves the chart goes on
			event.currentTarget.setPointerCapture?.(event.pointerId);
			const at = barAt(event);
			setDragging(true);
			setAnchor(at);
			setActive(at);
		},
		// a drag across the chart must not mark the page's text on the way
		onMouseDown: (event: React.MouseEvent) => event.preventDefault(),
		onPointerMove: (event: PointerEvent<HTMLElement>) =>
			setActive(barAt(event)),
		onPointerUp: (event: PointerEvent<HTMLElement>) => {
			if (!dragging) return;
			setDragging(false);
			choose(anchor ?? barAt(event), barAt(event));
			// a finger leaves nothing to hover
			if (event.pointerType === "touch") setActive(null);
		},
		onPointerCancel: stop,
		onPointerLeave: () => {
			if (!dragging) setActive(null);
		},
		onBlur: stop,
		onKeyDown,
	};

	return (
		<div
			ref={box}
			className="chart prc-chart"
			style={{ height }}
			{...chartBoxProps(
				`${of ? `Disk traffic of ${of}` : `NAS ${unit === "data" ? "traffic" : "requests"} of this server`} over time. Arrow keys move, Enter chooses a time.`,
			)}
			{...handlers}
		>
			<svg
				width={width}
				height={height}
				viewBox={`0 0 ${width} ${height}`}
				aria-hidden="true"
			>
				<defs>
					{shares.map((share, i) => (
						<g key={share}>
							<pattern
								id={`${id}-n${i}`}
								width="4"
								height="4"
								patternUnits="userSpaceOnUse"
								patternTransform="rotate(45)"
							>
								<rect width="2" height="4" data-s={shareSlot(share)} />
							</pattern>
							<pattern
								id={`${id}-u${i}`}
								width="4"
								height="4"
								patternUnits="userSpaceOnUse"
							>
								<rect width="2" height="2" data-s={shareSlot(share)} />
							</pattern>
						</g>
					))}
				</defs>
				{[0, 0.5, 1].map((f) => (
					<g key={f}>
						<line
							className="ch-gl"
							x1={LEFT}
							x2={width - RIGHT}
							y1={floor - f * plotH}
							y2={floor - f * plotH}
						/>
						<text
							className="ch-yt"
							x={LEFT - 6}
							y={floor - f * plotH + 3}
							textAnchor="end"
						>
							{axisLabel(max * f, unit)}
						</text>
					</g>
				))}
				{gaps.map((gap) => (
					<rect
						key={gap.from}
						className="prc-gap"
						x={x(gap.from)}
						y={TOP}
						width={x(gap.to) - x(gap.from)}
						height={plotH}
					/>
				))}
				{shown.map((bar) => (
					<Bar
						key={bar.from}
						bar={bar}
						shares={shares}
						pattern={id}
						left={x(bar.from)}
						width={x(bar.to) - x(bar.from)}
						floor={floor}
						h={h}
					/>
				))}
				{marked ? (
					<rect
						className="prc-chosen"
						x={clamp(x(marked.from), LEFT, width - RIGHT)}
						y={TOP}
						width={Math.max(
							2,
							clamp(x(marked.to), LEFT, width - RIGHT) -
								clamp(x(marked.from), LEFT, width - RIGHT),
						)}
						height={plotH}
					/>
				) : null}
				{disk ? <path className="prc-disk" d={disk} /> : null}
				{timeLabels(shown, range, narrow, timeZone).map(({ index, text }) => {
					const at = x((shown[index] as ChartBar).from);
					return (
						<text
							key={index}
							className="ch-yt"
							x={at}
							y={height - 5}
							textAnchor={
								at < LEFT + 24 ? "start" : at > width - 30 ? "end" : "middle"
							}
						>
							{text}
						</text>
					);
				})}
			</svg>
			{pointed ? (
				<Tip
					ref={tip}
					bar={pointed}
					unit={unit}
					// within an hour the day is plain; over more of them a time alone does not say which
					when={`${range === "1h" ? "" : `${formatWeekdayDate(pointed.from, timeZone)}, `}${formatTime(pointed.from, timeZone)} to ${formatTime(pointed.to, timeZone)}`}
				/>
			) : null}
		</div>
	);
}

const KINDS = ["named", "unnamed", "unknown"] as const;

function Bar({
	bar,
	shares,
	pattern,
	left,
	width,
	floor,
	h,
}: {
	bar: ChartBar;
	shares: readonly string[];
	pattern: string;
	left: number;
	width: number;
	floor: number;
	h: (value: number) => number;
}) {
	const gap = width > 4 ? 1 : 0;
	let y = floor;
	return shares.flatMap((share, i) => {
		const values = bar.shares.find((s) => s.share === share);
		if (!values) return [];
		return KINDS.flatMap((kind) => {
			if (values[kind] <= 0) return [];
			// a part that exists stays visible
			const part = Math.max(1, h(values[kind]));
			y -= part;
			return (
				<rect
					key={`${share} ${kind}`}
					data-s={shareSlot(share)}
					data-kind={kind}
					x={left + gap / 2}
					y={y}
					width={Math.max(0.8, width - gap)}
					height={part}
					style={
						kind === "named"
							? undefined
							: {
									fill: `url(#${pattern}-${kind === "unnamed" ? "n" : "u"}${i})`,
								}
					}
				/>
			);
		});
	});
}

function Tip({
	ref,
	bar,
	unit,
	when,
}: {
	ref: React.Ref<HTMLDivElement>;
	bar: ChartBar;
	unit: Unit;
	when: string;
}) {
	// an amount under the smallest number would read "–"
	const counts = (value: number) =>
		unit === "data" ? value >= QUIET_BYTES : value > 0;
	const moved = bar.shares.filter((s) => counts(stackOf(s)));
	return (
		<div className="ch-tip prc-tip" role="status" ref={ref}>
			<span className="t">{when}</span>
			{bar.gap ? (
				<span className="r">
					{bar.unread ? "Share counters not read" : "Not recorded"}
				</span>
			) : null}
			{bar.seenInPart ? <span className="r">Seen only in part</span> : null}
			{moved.map((s) => (
				<span className="r" key={s.share}>
					<ShareSquare share={s.share} />
					<span>{s.share}</span>
					<b>{rate(stackOf(s), unit)}</b>
					{counts(s.unnamed) ? (
						<span>not named {rate(s.unnamed, unit)}</span>
					) : null}
					{counts(s.unknown) ? (
						<span>not known {rate(s.unknown, unit)}</span>
					) : null}
				</span>
			))}
			{bar.disk !== null ? (
				<span className="r">
					<span>Disk</span>
					<b>{rate(bar.disk, unit)}</b>
				</span>
			) : null}
		</div>
	);
}
