import type { AutoUpdateSchedule } from "@neo/shared";
import { zonedParts } from "../backups/time.js";

// Due computation of auto-update (plan decision D1). A slot is a local day at `at` in the host zone; it is open for
// `windowMinutes`. The first candidate day is the day of the last run plus `everyDays` (today without a run); from
// there every allowed weekday is a candidate. A slot that closed without a run is skipped, so a missed run is tried on
// the next allowed day and `everyDays` then counts from that run.

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

export interface DueInput {
	schedule: AutoUpdateSchedule;
	windowMinutes: number;
	/** Start of the item's last run (any outcome), or null. */
	lastRunAt: number | null;
	now: number;
	zone: string;
}

export interface DueResult {
	/** The open slot `now` is inside, or null. */
	dueSlot: number | null;
	/** The next slot start after now (or the open one). */
	nextSlot: number;
}

interface Day {
	y: number;
	mo: number;
	d: number;
}

const dayOf = (ms: number, zone: string): Day => {
	const p = zonedParts(ms, zone);
	return { y: p.y, mo: p.mo, d: p.d };
};

const addDays = (day: Day, days: number): Day => {
	const t = new Date(Date.UTC(day.y, day.mo - 1, day.d) + days * DAY_MS);
	return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() };
};

const dayNumber = (day: Day): number =>
	Math.round(Date.UTC(day.y, day.mo - 1, day.d) / DAY_MS);

const weekdayOf = (day: Day): number =>
	new Date(Date.UTC(day.y, day.mo - 1, day.d)).getUTCDay();

/** Offset of the zone from UTC at an instant, in ms. */
function offsetAt(ms: number, zone: string): number {
	const p = zonedParts(ms, zone);
	return (
		Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi) -
		Math.floor(ms / MINUTE_MS) * MINUTE_MS
	);
}

/**
 * The instant of a wall-clock time. A time that does not exist (spring forward) maps to the first valid instant after
 * it, the moment the clock jumps. A time that exists twice (fall back) maps to its first occurrence.
 */
function slotStart(day: Day, h: number, mi: number, zone: string): number {
	const guess = Date.UTC(day.y, day.mo - 1, day.d, h, mi);
	const before = offsetAt(guess - DAY_MS, zone);
	const after = offsetAt(guess + DAY_MS, zone);
	if (before === after) return guess - before;
	const candidates = [guess - before, guess - after].sort((a, b) => a - b);
	const valid = candidates.filter((c) => {
		const p = zonedParts(c, zone);
		return (
			p.y === day.y &&
			p.mo === day.mo &&
			p.d === day.d &&
			p.h === h &&
			p.mi === mi
		);
	});
	if (valid[0] !== undefined) return valid[0];
	// The gap: walk to the minute at which the offset changes.
	const lo = candidates[0] as number;
	const hi = candidates[1] as number;
	const base = offsetAt(lo, zone);
	for (let m = lo; m <= hi; m += MINUTE_MS)
		if (offsetAt(m, zone) !== base) return m;
	return hi;
}

export function computeDue(i: DueInput): DueResult {
	const [hh, mm] = i.schedule.at.split(":").map(Number) as [number, number];
	const windowMs = i.windowMinutes * MINUTE_MS;
	const lastRunAt = i.lastRunAt === null ? null : Math.min(i.lastRunAt, i.now);
	const today = dayOf(i.now, i.zone);
	// A window is at most 6 h, so only yesterday's slot can still be open at the start of today.
	const yesterday = addDays(today, -1);
	let first = yesterday;
	if (lastRunAt !== null) {
		const earliest = addDays(dayOf(lastRunAt, i.zone), i.schedule.everyDays);
		if (dayNumber(earliest) > dayNumber(yesterday)) first = earliest;
	}
	// Weekdays are never empty, so a valid day is within a week; the bound only guards a bad schedule.
	for (let n = 0; n < 400; n++) {
		const day = addDays(first, n);
		if (i.schedule.weekdays && !i.schedule.weekdays.includes(weekdayOf(day)))
			continue;
		const start = slotStart(day, hh, mm, i.zone);
		const end = start + windowMs;
		if (end <= i.now) continue; // closed without a run: the next candidate
		if (lastRunAt !== null && lastRunAt >= start) continue; // a run started inside this slot
		if (start <= i.now) return { dueSlot: start, nextSlot: start };
		return { dueSlot: null, nextSlot: start };
	}
	return { dueSlot: null, nextSlot: i.now + DAY_MS };
}
