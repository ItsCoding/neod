// Days and weeks of the timeline and usage. Pure. A day is the caller's: the browser counts in its own time zone, and names
// it to neod where neod has to say a day.

import { z } from "zod";

const HOUR = 3_600_000;

const formats = new Map<string, Intl.DateTimeFormat>();

/** Without a zone, the one of whoever calls. Throws for a name the runtime does not know. */
function formatOf(zone: string | undefined): Intl.DateTimeFormat {
	const key = zone ?? "";
	let found = formats.get(key);
	if (!found) {
		found = new Intl.DateTimeFormat("en-US", {
			...(zone === undefined ? {} : { timeZone: zone }),
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		});
		formats.set(key, found);
	}
	return found;
}

/** An IANA time zone name the runtime knows. */
export const MemoryZone = z
	.string()
	.min(1)
	.max(64)
	.refine((zone) => {
		try {
			formatOf(zone);
			return true;
		} catch {
			return false;
		}
	});

/** What the clock of a zone says at an instant. */
export function clockIn(
	at: number,
	zone: string | undefined,
): {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
} {
	const parts = Object.fromEntries(
		formatOf(zone)
			.formatToParts(at)
			.map((part) => [part.type, Number(part.value)]),
	);
	return {
		year: parts.year ?? 0,
		month: parts.month ?? 0,
		day: parts.day ?? 0,
		hour: parts.hour ?? 0,
		minute: parts.minute ?? 0,
	};
}

/** `dayOf` in a zone that is named. */
export function dayIn(
	at: number,
	zone: string | undefined,
	dayEndsHour: number,
): string {
	let clock = clockIn(at, zone);
	if (clock.hour < dayEndsHour) clock = clockIn(at - dayEndsHour * HOUR, zone);
	return `${clock.year}-${String(clock.month).padStart(2, "0")}-${String(clock.day).padStart(2, "0")}`;
}

/** The instant a day of a zone begins, when a day ends at `dayEndsHour`. */
export function dayStartIn(
	day: string,
	zone: string | undefined,
	dayEndsHour: number,
): number {
	const [year, month, date] = day.split("-").map(Number) as [
		number,
		number,
		number,
	];
	const wall = Date.UTC(year, month - 1, date, dayEndsHour);
	const ahead = (at: number) => {
		const c = clockIn(at, zone);
		return (
			Date.UTC(c.year, c.month - 1, c.day, c.hour, c.minute) -
			Math.floor(at / 60_000) * 60_000
		);
	};
	// once by the offset there, once more by the offset where that lands: the clock may move in between
	return wall - ahead(wall - ahead(wall));
}

const isoDay = (date: Date) =>
	`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** The day an instant belongs to, as `YYYY-MM-DD`, when a day ends at `dayEndsHour` of the local clock. */
export function dayOf(at: number, dayEndsHour: number): string {
	const date = new Date(at);
	if (date.getHours() < dayEndsHour) date.setTime(at - dayEndsHour * HOUR);
	return isoDay(date);
}

/** The first day of the week `day` is in; `startsOn` 0: Sunday, 1: Monday. */
export function weekStartOf(day: string, startsOn: 0 | 1): string {
	const date = new Date(`${day}T12:00:00`);
	date.setDate(date.getDate() - ((date.getDay() - startsOn + 7) % 7));
	return isoDay(date);
}
