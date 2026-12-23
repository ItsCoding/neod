import type { HistoryBar } from "@neo/shared";
import { formatTime, formatWeekdayDate } from "@/lib/format";
import { type HistoryRange, seenWhole } from "./history-texts";
import { zoneParts } from "./zone";

/** The numbers of the history's chart, apart from its drawing. */

export type Unit = "data" | "requests";

/** One share in one bar, in bytes a second or requests a minute, in the three kinds that add up to all. */
export interface ChartShare {
	share: string;
	named: number;
	unnamed: number;
	unknown: number;
}

export interface ChartBar {
	from: number;
	to: number;
	/** More than half of it is not recorded: nothing is drawn for the NAS, and it is grey. */
	gap: boolean;
	/** A grey bar of time that was recorded: only the share counters are missing. */
	unread: boolean;
	/** Drawn, but not all of it was seen: its numbers do not speak for the whole bar. */
	seenInPart: boolean;
	/** The server's drives in bytes a second; null when not recorded, and in requests. */
	disk: number | null;
	shares: ChartShare[];
}

const MB = 1_000_000;

export function chartBars(bars: readonly HistoryBar[], unit: Unit): ChartBar[] {
	return bars.map((bar) => {
		const half = (bar.to - bar.from) / 2000;
		const gap = bar.shareSeconds < half;
		// rates are over what was seen, never over the whole bar
		const per = (amount: number) =>
			(amount * (unit === "data" ? 1 : 60)) / bar.shareSeconds;
		return {
			from: bar.from,
			to: bar.to,
			gap,
			unread: gap && bar.recordedSeconds >= half,
			seenInPart: !gap && !seenWhole(bar, bar),
			disk:
				unit === "data" && bar.recordedSeconds >= half
					? bar.diskBytes / bar.recordedSeconds
					: null,
			shares: gap
				? []
				: bar.shares.map((s) => ({
						share: s.share,
						named: per(unit === "data" ? s.namedBytes : s.namedRequests),
						unnamed: per(unit === "data" ? s.unnamedBytes : s.unnamedRequests),
						unknown: per(unit === "data" ? s.unknownBytes : s.unknownRequests),
					})),
		};
	});
}

/** The shares of the chart in the order they are stacked: by name, so that each keeps its place from bar to bar. */
export const chartShares = (bars: readonly HistoryBar[]): string[] =>
	[...new Set(bars.flatMap((b) => b.shares.map((s) => s.share)))].sort((a, b) =>
		a.localeCompare(b),
	);

export const stackOf = (share: ChartShare): number =>
	share.named + share.unnamed + share.unknown;

/** A round number at or over `value`. */
function round(value: number): number {
	const power = 10 ** Math.floor(Math.log10(value));
	return (
		[1, 2, 4, 6, 8, 10].map((m) => m * power).find((x) => x >= value) ?? value
	);
}

/** The top of the chart: at least 1 MB/s, or 10 requests a minute. */
export function axisMax(bars: readonly ChartBar[], unit: Unit): number {
	const peak = bars.reduce(
		(max, bar) =>
			Math.max(
				max,
				bar.disk ?? 0,
				bar.shares.reduce((n, s) => n + stackOf(s), 0),
			),
		0,
	);
	return unit === "data"
		? round(Math.max(1, peak / MB)) * MB
		: round(Math.max(10, peak));
}

/** A value on the axis, whose unit stands over the chart. */
export function axisLabel(value: number, unit: Unit): string {
	if (unit === "data") return String(Number((value / MB).toFixed(1)));
	const whole = Math.round(value);
	return whole >= 1000 ? `${whole / 1000}k` : String(whole);
}

/** Minutes from one time label to the next: wide and narrow. */
const LABEL_EVERY: Record<HistoryRange, [number, number]> = {
	"1h": [10, 20],
	"24h": [240, 480],
	"7d": [1440, 2880],
};

/** The bars that start at a round time of the host, with what is written under them. */
export function timeLabels(
	bars: readonly ChartBar[] | readonly HistoryBar[],
	range: HistoryRange,
	narrow: boolean,
	timeZone?: string,
): { index: number; text: string }[] {
	const every = LABEL_EVERY[range][narrow ? 1 : 0];
	const step = bars[0] ? (bars[0].to - bars[0].from) / 60_000 : 0;
	return bars.flatMap((bar, index) => {
		const { day, minutes } = zoneParts(bar.from, timeZone);
		// the first bar of each stretch, so that a change of the host's clock does not lose the labels after it
		if (minutes % Math.min(every, 1440) >= step) return [];
		if (every > 1440 && day % 2 === 1) return [];
		return [
			{
				index,
				text:
					range === "7d"
						? formatWeekdayDate(bar.from, timeZone)
						: formatTime(bar.from, timeZone),
			},
		];
	});
}
