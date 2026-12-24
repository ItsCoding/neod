import { DISK_FULL_DAY_SHARE, type DiskDayKey } from "@neo/shared";
import { bucketKeys, zonedToUtc } from "../backups/time.js";

// Local days of this server, as keys (`YYYY-MM-DD`). A day lasts 23 or 25 hours when the clock changes for summer time.

const DAY_MS = 86_400_000;

export const dayKey = (ms: number, zone: string): DiskDayKey =>
	bucketKeys(ms, zone).day;

const parts = (day: DiskDayKey): [number, number, number] => {
	const [y = 0, mo = 1, d = 1] = day.split("-").map(Number);
	return [y, mo, d];
};

/** The day `by` calendar days after `day` (before it, when negative). */
export function shiftDay(day: DiskDayKey, by: number): DiskDayKey {
	const [y, mo, d] = parts(day);
	return new Date(Date.UTC(y, mo - 1, d) + by * DAY_MS)
		.toISOString()
		.slice(0, 10);
}

/** The last `count` days up to and with `today`, oldest first. */
export const daysUpTo = (today: DiskDayKey, count: number): DiskDayKey[] =>
	Array.from({ length: count }, (_, i) => shiftDay(today, i - count + 1));

/** The instant at which `day` begins. */
export function dayStart(day: DiskDayKey, zone: string): number {
	const [y, mo, d] = parts(day);
	return zonedToUtc(y, mo, d, 0, 0, zone);
}

export const dayLength = (day: DiskDayKey, zone: string): number =>
	dayStart(shiftDay(day, 1), zone) - dayStart(day, zone);

export interface DayShare {
	day: DiskDayKey;
	/** How much of the interval lies in this day. */
	ms: number;
	bytes: number;
}

/**
 * What an interval puts on each local day it touches: its bytes by the time spent in each. The shares are whole numbers that add
 * up to `bytes`. An interval without a length is all on the day it ends.
 */
export function splitByDay(
	from: number,
	to: number,
	bytes: number,
	zone: string,
): DayShare[] {
	if (to <= from) return [{ day: dayKey(to, zone), ms: 0, bytes }];
	const out: DayShare[] = [];
	let at = from;
	let given = 0;
	while (at < to) {
		const day = dayKey(at, zone);
		let next = dayStart(shiftDay(day, 1), zone);
		// a zone that skips midnight itself
		if (next <= at) next = at + 3_600_000;
		const end = Math.min(next, to);
		const upTo =
			end === to ? bytes : Math.round((bytes * (end - from)) / (to - from));
		out.push({ day, ms: end - at, bytes: upTo - given });
		given = upTo;
		at = end;
	}
	return out;
}

/** The days of which at least nine tenths were counted. */
export function fullDays<T extends { day: DiskDayKey; coveredMs: number }>(
	rows: readonly T[],
	zone: string,
): T[] {
	return rows.filter(
		(row) => row.coveredMs >= DISK_FULL_DAY_SHARE * dayLength(row.day, zone),
	);
}
