/**
 * The one byte formatter and the one date formatter of the web app (design rule 8). Bytes use decimal units, like the line
 * speeds and the disk sizes the host reports; dates and times follow the browser's locale (no hard-coded "en-GB" or "en-US").
 */

import { formatSize } from "@neo/shared";

const DASH = "—";

/** "0 B", "200 MB", "1.5 GB", "24 GB" (base 1000, one decimal below 10); a dash without a value. */
export function formatBytes(bytes: number | null | undefined): string {
	if (bytes === null || bytes === undefined || !Number.isFinite(bytes))
		return DASH;
	return formatSize(bytes);
}

type Moment = number | Date;
const at = (moment: Moment) =>
	moment instanceof Date ? moment : new Date(moment);
/** A bad timestamp (NaN) reads as a dash, like a missing size: `Intl.DateTimeFormat#format` would throw and take the view down. */
const invalid = (moment: Moment) => Number.isNaN(at(moment).getTime());

/**
 * Building an `Intl.DateTimeFormat` is the expensive part of formatting a date (`toLocaleTimeString` with options builds a
 * new one on every call), and a chart formats a date per point. So each formatter is built once per locale, options and zone.
 *
 * ponytail: the formatters without an explicit `timeZone` keep the browser's zone (and locale) they were built with. After the
 * computer's time zone or language changes with the panel open (travel), clocks, charts and lists show the old zone until the
 * page is reloaded. Ceiling: a panel left open across a zone change. Upgrade if that matters: clear `formatters` on
 * `visibilitychange`/`languagechange`.
 */
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(
	locale: string | undefined,
	options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
	const key = `${locale ?? ""}|${JSON.stringify(options)}`;
	let cached = formatters.get(key);
	if (!cached) {
		cached = new Intl.DateTimeFormat(locale, options);
		formatters.set(key, cached);
	}
	return cached;
}

const partsOf = (
	date: Date,
	options: Intl.DateTimeFormatOptions,
): Record<string, string> =>
	Object.fromEntries(
		// a fixed locale: the parts are put together by the caller
		formatter("en-US", options)
			.formatToParts(date)
			.map((p) => [p.type, p.value]),
	);

/** The IANA name of this device's time zone, to send to the server. */
export const deviceTimeZone = (): string =>
	Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The name of a zone as this browser writes it: "Asia/Calcutta" and "Asia/Kolkata" are one. An unknown zone stays as it is. */
export function canonicalZone(timeZone: string): string {
	try {
		return new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions()
			.timeZone;
	} catch {
		return timeZone;
	}
}

/** Whether this browser knows the zone: with one it does not know no time can be written. */
export function isZone(timeZone: string): boolean {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone });
		return true;
	} catch {
		return false;
	}
}

/** "GMT+1": how far a zone this browser knows is from UTC at that moment, as it names it. Not a date. */
export function zoneOffsetName(moment: Moment, timeZone: string): string {
	return (
		partsOf(at(moment), { timeZone, timeZoneName: "shortOffset" })
			.timeZoneName ?? ""
	);
}

/** "14 Dec 2026". `timeZone` (an IANA name, the host's) reads the instant in that zone; without it the browser's zone is used. */
export function formatDate(moment: Moment, timeZone?: string): string {
	if (invalid(moment)) return DASH;
	return formatter(undefined, {
		day: "numeric",
		month: "short",
		year: "numeric",
		timeZone,
	}).format(at(moment));
}

/** "04:01" (or "4:01 AM", as the browser's locale writes it); `seconds` adds them ("04:01:09"). */
export function formatTime(
	moment: Moment,
	timeZone?: string,
	seconds = false,
): string {
	if (invalid(moment)) return DASH;
	return formatter(undefined, {
		hour: "2-digit",
		minute: "2-digit",
		second: seconds ? "2-digit" : undefined,
		timeZone,
	}).format(at(moment));
}

/** "14 Dec 2026, 04:01". */
export function formatDateTime(moment: Moment, timeZone?: string): string {
	if (invalid(moment)) return DASH;
	return `${formatDate(moment, timeZone)}, ${formatTime(moment, timeZone)}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const shortDate = (moment: Date, withYear: boolean, timeZone?: string) =>
	formatter(undefined, {
		day: "numeric",
		month: "short",
		...(withYear ? { year: "numeric" } : {}),
		timeZone,
	}).format(moment);

/** "14 Dec": a day without the year, for chart axes and short lists of the last weeks. */
export function formatShortDate(moment: Moment, timeZone?: string): string {
	if (invalid(moment)) return DASH;
	return shortDate(at(moment), false, timeZone);
}

/** "Sat": the day of the week alone, for the next few days. */
export function formatWeekday(moment: Moment, timeZone?: string): string {
	if (invalid(moment)) return DASH;
	return formatter(undefined, { weekday: "short", timeZone }).format(
		at(moment),
	);
}

/** "14 Dec 04:01": day and time without the year, for chart axes over days and logs of the last weeks. */
export function formatShortDateTime(moment: Moment, timeZone?: string): string {
	if (invalid(moment)) return DASH;
	return `${formatShortDate(moment, timeZone)} ${formatTime(moment, timeZone)}`;
}

/** "Sun 04:01": the weekday and the time, for a chart axis over a week. */
export function formatWeekdayTime(moment: Moment, timeZone?: string): string {
	if (invalid(moment)) return DASH;
	return `${formatter(undefined, { weekday: "short", timeZone }).format(at(moment))} ${formatTime(moment, timeZone)}`;
}

/** "Sun 25 Oct": a day of the last weeks, with its weekday. */
export function formatWeekdayDate(moment: Moment, timeZone?: string): string {
	if (invalid(moment)) return DASH;
	return `${formatter(undefined, { weekday: "short", timeZone }).format(at(moment))} ${formatShortDate(moment, timeZone)}`;
}

/** "14:05:09": the running clock of a named zone, 24-hour. */
export function formatZoneClock(moment: Moment, timeZone: string): string {
	if (invalid(moment)) return DASH;
	return formatter("en-GB", {
		timeZone,
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hourCycle: "h23",
	}).format(at(moment));
}

/** "Fri 18 Dec 2026, 14:05" in a named zone. */
export function formatZoneDateTime(moment: Moment, timeZone: string): string {
	if (invalid(moment)) return DASH;
	const date = at(moment);
	const part = partsOf(date, {
		timeZone,
		weekday: "short",
		day: "numeric",
		month: "short",
		year: "numeric",
	});
	const time = formatter("en-GB", {
		timeZone,
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).format(date);
	return `${part.weekday} ${part.day} ${part.month} ${part.year}, ${time}`;
}

/** "2026-12-24": the day of the calendar in a zone (the browser's without one). To compare days with, never shown. */
export function calendarDay(moment: Moment, timeZone?: string): string {
	if (invalid(moment)) return "";
	const part: Record<string, string> = {};
	// a fixed locale: these are put together for comparing, not for reading
	for (const p of formatter("en-US", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).formatToParts(at(moment)))
		part[p.type] = p.value;
	return `${part.year}-${part.month}-${part.day}`;
}

/**
 * Words of a day ("2026-12-24") for the titles of a calendar, such as "24 – 30 Dec 2026", and for days named inside an English
 * sentence. The one place with a fixed locale: these texts are put together from parts in the order of the app's English,
 * which another locale's words would not fit.
 */
export const calendarWords = (
	day: string,
	options: Pick<
		Intl.DateTimeFormatOptions,
		"weekday" | "day" | "month" | "year"
	>,
): string => {
	const noon = Date.parse(`${day}T12:00:00Z`);
	return Number.isNaN(noon)
		? DASH
		: formatter("en-GB", { ...options, timeZone: "UTC" }).format(noon);
};

/**
 * What an instant is on the clock of a zone, as numbers to reckon with (bar boundaries, axis labels). Without a time zone,
 * the browser's.
 */
export function zoneParts(
	at: number,
	timeZone?: string,
): {
	/** Day of the month. */
	day: number;
	/** Minutes since midnight. */
	minutes: number;
	/** How far the zone's clock is ahead of UTC. */
	offsetMs: number;
} {
	const whole = Math.floor(at / 60_000) * 60_000;
	const part: Record<string, number> = {};
	// a fixed locale: these are read back as numbers, never shown
	for (const p of formatter("en-US", {
		timeZone,
		hourCycle: "h23",
		year: "numeric",
		month: "numeric",
		day: "numeric",
		hour: "numeric",
		minute: "numeric",
	}).formatToParts(whole))
		part[p.type] = Number(p.value);
	const { year = 0, month = 1, day = 1, hour = 0, minute = 0 } = part;
	return {
		day,
		minutes: hour * 60 + minute,
		offsetMs: Date.UTC(year, month - 1, day, hour, minute) - whole,
	};
}

/** "Sun 25 Oct 18:42": the menu bar clock. `locale` is for tests; the app uses the browser's. */
export function formatDayClock(moment: Moment, locale?: string): string {
	if (invalid(moment)) return DASH;
	const date = at(moment);
	const day = formatter(locale, {
		weekday: "short",
		day: "numeric",
		month: "short",
	}).format(date);
	const time = formatter(locale, {
		hour: "2-digit",
		minute: "2-digit",
	}).format(date);
	return `${day} ${time}`;
}

/**
 * The span of a chart or a log: "04:01 – 05:01" within a day; once it covers 24 hours or more each end gets its date
 * ("13 Dec 04:01 – 14 Dec 05:01", with the year when the ends are in different years).
 */
export function formatRange(from: Moment, to: Moment): string {
	if (invalid(from) || invalid(to)) return DASH;
	const start = at(from);
	const end = at(to);
	if (Math.abs(end.getTime() - start.getTime()) < DAY_MS)
		return `${formatTime(start)} – ${formatTime(end)}`;
	const withYear = start.getFullYear() !== end.getFullYear();
	return `${shortDate(start, withYear)} ${formatTime(start)} – ${shortDate(end, withYear)} ${formatTime(end)}`;
}
