import {
	dayOf,
	type MemoryDays,
	type MemoryLimit,
	type MemoryLimitWindow,
} from "@neo/shared";
import { calendarDay, calendarWords, zoneParts } from "@/lib/format";
import { plural } from "./model";
import { clockText, dayStart } from "./timeline-model";

// The words and numbers of the usage screen. Pure; times are the browser's own.

const HOUR = 3_600_000;
/** A reading older than this says when it was made. */
export const STALE_MS = 2 * HOUR;

export const WINDOW_NAMES: Record<MemoryLimitWindow, [string, string]> = {
	five_hour: ["5-hour limit", "5-hour"],
	seven_day: ["Weekly limit", "weekly"],
	spend_limit: ["Spend limit", "spend"],
};

const isoDay = (at: number) => dayOf(at, 0);
const weekdayOf = (at: number, weekday: "short" | "long") =>
	calendarWords(calendarDay(at), { weekday });

export const stamp = (at: number) =>
	`${weekdayOf(at, "short")} ${clockText(at)}`;
export const stampLong = (at: number) =>
	`${weekdayOf(at, "long")} ${clockText(at)}`;

/** "12:40" today, else "Friday 20:00". */
export const when = (at: number, now: number) =>
	isoDay(at) === isoDay(now) ? clockText(at) : stampLong(at);

const partOfDay = (at: number) => {
	const hour = Math.floor(zoneParts(at).minutes / 60);
	return hour < 5 || hour >= 22
		? "night"
		: hour < 12
			? "morning"
			: hour < 17
				? "afternoon"
				: "evening";
};

function inWords(at: number, now: number): string {
	const part = partOfDay(at);
	if (isoDay(at) === isoDay(now))
		return part === "night" ? "tonight" : `this ${part}`;
	return `on ${weekdayOf(at, "long")} ${part}`;
}

export function left(ms: number): string {
	const minutes = Math.max(0, Math.round(ms / 60_000));
	if (minutes >= 1440)
		return `${plural(Math.floor(minutes / 1440), "day")} ${Math.floor((minutes % 1440) / 60)} h`;
	if (minutes >= 60) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
	return `${minutes} min`;
}

export type Verdict = {
	badge: "success" | "warn" | "error" | "neutral";
	icon: "check" | "alert-triangle" | "lock" | "clock";
	word: string;
};

export function verdictOf(limit: MemoryLimit): Verdict | null {
	const verdict = limit.forecast?.verdict;
	if (!verdict) return null;
	const near = (limit.percent ?? 0) >= 80 && verdict !== "reached";
	const all: Record<typeof verdict, Verdict> = {
		ok: { badge: "success", icon: "check", word: "On track" },
		tight: { badge: "warn", icon: "alert-triangle", word: "Tight" },
		"runs-out": { badge: "warn", icon: "alert-triangle", word: "Will run out" },
		reached: { badge: "error", icon: "lock", word: "Reached" },
		early: { badge: "neutral", icon: "clock", word: "Too early to say" },
	};
	if (!near) return all[verdict];
	return verdict === "ok"
		? { badge: "warn", icon: "alert-triangle", word: "Close to the limit" }
		: { ...all[verdict], badge: "warn" };
}

export function sentence(limit: MemoryLimit, now: number): string {
	const f = limit.forecast;
	if (!f) return "";
	const [, name] = WINDOW_NAMES[limit.window];
	const sameDay = isoDay(f.resetsAt) === isoDay(now);
	if (f.verdict === "reached")
		return `Claude answers again at ${when(f.resetsAt, now)}.`;
	if (f.verdict === "early")
		return "The window has just started; a forecast follows when there is more to go on.";
	if (f.verdict === "runs-out" && f.hitsAt !== null) {
		const early = f.resetsAt - f.hitsAt;
		return `At this pace the ${name} limit is reached ${inWords(f.hitsAt, now)}, about ${early >= 20 * HOUR ? plural(Math.round(early / (24 * HOUR)), "day") : left(early)} before it resets.`;
	}
	return `At this pace about ${Math.round(f.projected)} % is used when it resets ${sameDay ? "at" : "on"} ${when(f.resetsAt, now)}.`;
}

/** The colours of a chart belong to a name, not to its place in what is shown. The fourth holds the rest. */
export const SLOTS = 4;

export function slotsOf(
	order: readonly string[],
): (key: string | null) => number {
	const own = order.length > SLOTS ? SLOTS - 1 : order.length;
	return (key) => {
		const index = key === null ? -1 : order.indexOf(key);
		return index >= 0 && index < own ? index + 1 : SLOTS;
	};
}

export interface DayBar {
	day: string;
	/** By slot, smallest slot first. */
	parts: { slot: number; tokens: number }[];
	total: number;
	/** No computer reported anything of this day. */
	missing: boolean;
}

/** The last `count` days up to `today`, from tokens per hour. */
export function dayBars(
	data: MemoryDays,
	days: readonly string[],
	dayEnds: number,
	slot: (key: string | null) => number,
): DayBar[] {
	return days.map((day) => {
		const from = dayStart(day, dayEnds);
		const to = from + 24 * HOUR;
		const sums = new Map<number, number>();
		for (const row of data.rows)
			if (dayOf(row.at, dayEnds) === day)
				sums.set(slot(row.key), (sums.get(slot(row.key)) ?? 0) + row.tokens);
		const parts = [...sums]
			.sort(([a], [b]) => a - b)
			.map(([s, tokens]) => ({ slot: s, tokens }));
		const total = parts.reduce((n, p) => n + p.tokens, 0);
		return {
			day,
			parts,
			total,
			missing:
				total === 0 &&
				data.noReport.some(
					(gap) => gap.from <= from && gap.to >= Math.min(to, Date.now()),
				),
		};
	});
}
