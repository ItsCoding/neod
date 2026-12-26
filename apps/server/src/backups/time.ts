import { isKnownZone, type Weekday } from "@neo/shared";

// Wall-clock arithmetic in the host's time zone (times are stored as UTC epoch ms; D8 says 03:30 host time). Daylight
// saving: a local time that does not exist (the hour skipped in spring) is moved forward by that hour, a local time that
// exists twice (autumn) is taken once. Either way a daily time happens once a day.

const DAY_MS = 86_400_000;
const WEEKDAY_INDEX: Weekday[] = [
	"sun",
	"mon",
	"tue",
	"wed",
	"thu",
	"fri",
	"sat",
];

interface Parts {
	y: number;
	mo: number;
	d: number;
	h: number;
	mi: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string): Intl.DateTimeFormat {
	let f = formatters.get(zone);
	if (!f) {
		f = new Intl.DateTimeFormat("en-US", {
			timeZone: zone,
			hourCycle: "h23",
			year: "numeric",
			month: "numeric",
			day: "numeric",
			hour: "numeric",
			minute: "numeric",
		});
		formatters.set(zone, f);
	}
	return f;
}

/** The wall-clock date and time of an instant in a zone. */
export function zonedParts(ms: number, zone: string): Parts {
	const out: Record<string, number> = {};
	for (const part of formatter(zone).formatToParts(new Date(ms)))
		if (part.type !== "literal") out[part.type] = Number(part.value);
	return {
		y: out.year as number,
		mo: out.month as number,
		d: out.day as number,
		h: out.hour as number,
		mi: out.minute as number,
	};
}

/** Offset of the zone from UTC at an instant, in ms (whole minutes). */
function offsetAt(ms: number, zone: string): number {
	const p = zonedParts(ms, zone);
	return (
		Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi) - Math.floor(ms / 60_000) * 60_000
	);
}

/** The instant at which the wall clock of `zone` shows this date and time (see the note above for the odd days). */
export function zonedToUtc(
	y: number,
	mo: number,
	d: number,
	h: number,
	mi: number,
	zone: string,
): number {
	const guess = Date.UTC(y, mo - 1, d, h, mi);
	const first = guess - offsetAt(guess, zone);
	const second = guess - offsetAt(first, zone);
	return second;
}

/** Weekday of a wall-clock date. */
export const weekdayOf = (y: number, mo: number, d: number): Weekday =>
	WEEKDAY_INDEX[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()] as Weekday;

const addDays = (p: Pick<Parts, "y" | "mo" | "d">, days: number) => {
	const t = new Date(Date.UTC(p.y, p.mo - 1, p.d) + days * DAY_MS);
	return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() };
};

function at(
	ms: number,
	time: string,
	days: Weekday[],
	zone: string,
	dir: 1 | -1,
) {
	const [hh, mm] = time.split(":").map(Number) as [number, number];
	const today = zonedParts(ms, zone);
	for (let i = 0; i <= 8; i++) {
		const date = addDays(today, dir * i);
		if (days.length > 0 && !days.includes(weekdayOf(date.y, date.mo, date.d)))
			continue;
		const t = zonedToUtc(date.y, date.mo, date.d, hh, mm, zone);
		if (dir === -1 ? t <= ms : t > ms) return t;
	}
	return null;
}

/** The latest planned time at or before `now`; null when the schedule has no day in the last 8. */
export const lastPlanned = (
	now: number,
	time: string,
	days: Weekday[],
	zone: string,
): number | null => at(now, time, days, zone, -1);

/** The next planned time after `now`. */
export const nextPlanned = (
	now: number,
	time: string,
	days: Weekday[],
	zone: string,
): number | null => at(now, time, days, zone, 1);

/**
 * The host's time zone (`TZ` or the system's). A zone set by hand that times cannot be computed in counts as UTC, so that
 * the schedulers go on.
 */
export const hostZone = (): string => {
	const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	return zone && isKnownZone(zone) ? zone : "UTC";
};

/** Starts of the local day, ISO week (Monday) and month of an instant, as keys. */
export function bucketKeys(
	ms: number,
	zone: string,
): {
	day: string;
	week: string;
	month: string;
} {
	const p = zonedParts(ms, zone);
	const pad = (n: number) => String(n).padStart(2, "0");
	const dow = (new Date(Date.UTC(p.y, p.mo - 1, p.d)).getUTCDay() + 6) % 7;
	const monday = addDays(p, -dow);
	return {
		day: `${p.y}-${pad(p.mo)}-${pad(p.d)}`,
		week: `${monday.y}-${pad(monday.mo)}-${pad(monday.d)}`,
		month: `${p.y}-${pad(p.mo)}`,
	};
}
