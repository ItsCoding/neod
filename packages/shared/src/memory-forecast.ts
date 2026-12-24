// The forecast of a Claude limit, after the owner's `forecast` mod (MIT): the rate since the window opened, or of the last two
// hours, carried on until the reset. Pure; all times are ms since the epoch, all rates percent per hour.

const HOUR = 3_600_000;
const RECENT_MS = 2 * HOUR;
/** Under this span a "recent" slope says nothing: the average is taken instead. */
const RECENT_SPAN_MIN_MS = HOUR / 4;
/** A fall this large inside one window is not rounding. */
const DROP_POINTS = 10;
const TIGHT_FROM = 85;

export const LIMIT_WINDOW_MS = {
	five_hour: 5 * HOUR,
	seven_day: 7 * 24 * HOUR,
} as const;

export interface LimitSample {
	at: number;
	percent: number;
	resetsAt: number;
}

export type LimitVerdict = "early" | "ok" | "tight" | "runs-out" | "reached";
export type ForecastBasis = "average" | "recent";

export interface LimitForecast {
	verdict: LimitVerdict;
	/** The newest reading, and when it was made. */
	percent: number;
	asOf: number;
	resetsAt: number;
	rate: number;
	/** The percentage at the reset, at that rate. */
	projected: number;
	/** When 100 % is reached; only where that is before the reset. */
	hitsAt: number | null;
	/** The highest rate that still reaches the reset. */
	safeRate: number;
}

/** Readings grouped by the window they belong to, oldest first. Reset times differ by seconds: the same minute, the same one. */
export function limitWindows(samples: LimitSample[]): LimitSample[][] {
	const groups = new Map<number, LimitSample[]>();
	for (const sample of [...samples].sort((a, b) => a.at - b.at)) {
		const minute = Math.round(sample.resetsAt / 60_000);
		const group = groups.get(minute);
		if (group) group.push(sample);
		else groups.set(minute, [sample]);
	}
	return [...groups].sort(([a], [b]) => a - b).map(([, readings]) => readings);
}

/** The forecast of one window's readings, oldest first. Null without a reading, and once the window is over. */
export function forecastLimit(
	window: LimitSample[],
	windowMs: number,
	basis: ForecastBasis,
	now: number,
): LimitForecast | null {
	const last = window.at(-1);
	if (!last || last.resetsAt <= now) return null;
	const left = (last.resetsAt - now) / HOUR;
	const start = last.resetsAt - windowMs;
	const elapsed = windowMs / HOUR - left;
	const average = elapsed > 0.1 ? last.percent / elapsed : 0;
	const first = window.find(
		(sample) => sample.at >= Math.max(now - RECENT_MS, start),
	);
	const recent =
		first && last.at - first.at >= RECENT_SPAN_MIN_MS
			? Math.max(
					0,
					(last.percent - first.percent) / ((last.at - first.at) / HOUR),
				)
			: average;
	const rate = basis === "recent" ? recent : average;
	const projected = last.percent + rate * left;
	const toLimit =
		rate > 0
			? Math.max(0, 100 - last.percent) / rate
			: Number.POSITIVE_INFINITY;
	const verdict: LimitVerdict =
		last.percent >= 100
			? "reached"
			: elapsed < windowMs / HOUR / 20
				? "early"
				: toLimit < left
					? "runs-out"
					: projected >= TIGHT_FROM
						? "tight"
						: "ok";
	return {
		verdict,
		percent: last.percent,
		asOf: last.at,
		resetsAt: last.resetsAt,
		rate,
		projected,
		hitsAt: verdict === "runs-out" ? now + toLimit * HOUR : null,
		safeRate: Math.max(0, 100 - last.percent) / left,
	};
}

/** Where the percentage of one window fell: a limit reset was probably used. */
export function limitDrops(
	window: LimitSample[],
): { at: number; from: number; to: number }[] {
	const drops: { at: number; from: number; to: number }[] = [];
	for (let i = 1; i < window.length; i++) {
		const before = window[i - 1] as LimitSample;
		const sample = window[i] as LimitSample;
		if (before.percent - sample.percent >= DROP_POINTS)
			drops.push({ at: sample.at, from: before.percent, to: sample.percent });
	}
	return drops;
}
