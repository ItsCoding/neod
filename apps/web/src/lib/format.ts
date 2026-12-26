/**
 * The one byte formatter and the one date formatter of the web app (design rule 8). Bytes use decimal units, like the line
 * speeds and the disk sizes the host reports. Dates and times are written as the owner chose (Settings > Date, time &
 * name); "Automatic", the default, follows the browser's locale (no hard-coded "en-GB" or "en-US").
 */

import { clockWords, formatSize, type Regional } from "@neo/shared";

const DASH = "—";

const AUTOMATIC: Regional = { date: "auto", time: "auto" };
let regional: Regional = AUTOMATIC;

/**
 * The owner's choice, from their preferences (`features/desktop/prefs-api`). Whoever sets it does so before the page draws
 * with it; what is on screen already takes it at its next draw.
 */
export function setRegional(next: Regional | undefined): void {
	regional = next ?? AUTOMATIC;
}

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

/**
 * A date in the owner's form. `auto` is the locale of "Automatic": the browser's where it is undefined. The forms chosen by
 * name are English, like the rest of the panel. Without a day of the month ("Friday", "December 2026") there is no order to
 * choose, so ISO keeps the words too.
 */
function writeDate(
	date: Date,
	options: Intl.DateTimeFormatOptions,
	auto?: string,
): string {
	if (regional.date === "auto") return formatter(auto, options).format(date);
	const locale = regional.date === "mdy" ? "en-US" : "en-GB";
	if (regional.date !== "iso" || !options.day)
		return formatter(locale, options).format(date);
	const { timeZone, weekday, year } = options;
	const part = partsOf(date, {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	});
	const day = `${part.month}-${part.day}`;
	const full = year ? `${part.year}-${day}` : day;
	return weekday
		? `${formatter(locale, { weekday, timeZone }).format(date)} ${full}`
		: full;
}

/** A time of day in the owner's form: "04:01" or "4:01 AM", else as the locale writes it. */
function writeTime(
	date: Date,
	timeZone?: string,
	seconds = false,
	auto?: string,
): string {
	const second = seconds ? ("2-digit" as const) : undefined;
	if (regional.time === "24h")
		return formatter("en-GB", {
			hour: "2-digit",
			minute: "2-digit",
			second,
			hourCycle: "h23",
			timeZone,
		}).format(date);
	// some browsers set AM and PM apart with a narrow space: a plain one, as in `clockWords`
	if (regional.time === "12h")
		return formatter("en-US", {
			hour: "numeric",
			minute: "2-digit",
			second,
			hour12: true,
			timeZone,
		})
			.format(date)
			.replace(/\u202f/g, " ");
	return formatter(auto, {
		hour: "2-digit",
		minute: "2-digit",
		second,
		timeZone,
	}).format(date);
}

/** A time kept as "HH:MM" (a schedule), in the owner's form. "Automatic" shows it as it is kept. */
export const formatClock = (text: string): string => clockWords(text, regional);

const noonOf = (day: string) => Date.parse(`${day}T12:00:00Z`);

/**
 * A plain day ("2026-12-24") where a screen words it in its own way: that way while the date is "Automatic" (`auto`),
 * else the owner's form with what `options` asks for.
 */
export function formatPlainDay(
	day: string,
	options: Pick<
		Intl.DateTimeFormatOptions,
		"weekday" | "day" | "month" | "year"
	>,
	auto: () => string,
): string {
	const noon = noonOf(day);
	return regional.date === "auto" || Number.isNaN(noon)
		? auto()
		: writeDate(new Date(noon), { ...options, timeZone: "UTC" });
}

/**
 * A range of plain days, with years. "24 – 30 Dec 2026" is the panel's own order and that of "day month year" (`auto`);
 * the two other forms have theirs.
 */
export function formatDayRange(
	from: string,
	to: string,
	auto: () => string,
): string {
	if (regional.date === "iso") return `${from} – ${to}`;
	if (regional.date !== "mdy") return auto();
	const month = (day: string) =>
		writeDate(new Date(noonOf(day)), { month: "short", timeZone: "UTC" });
	const number = (day: string) => Number(day.slice(8));
	const year = (day: string) => day.slice(0, 4);
	if (from.slice(0, 7) === to.slice(0, 7))
		return `${month(from)} ${number(from)} – ${number(to)}, ${year(to)}`;
	const start = `${month(from)} ${number(from)}`;
	const end = `${month(to)} ${number(to)}, ${year(to)}`;
	return year(from) === year(to)
		? `${start} – ${end}`
		: `${start}, ${year(from)} – ${end}`;
}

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
	return writeDate(at(moment), {
		day: "numeric",
		month: "short",
		year: "numeric",
		timeZone,
	});
}

/** "04:01" or "4:01 AM"; `seconds` adds them ("04:01:09"). */
export function formatTime(
	moment: Moment,
	timeZone?: string,
	seconds = false,
): string {
	if (invalid(moment)) return DASH;
	return writeTime(at(moment), timeZone, seconds);
}

/** "14 Dec 2026, 04:01". */
export function formatDateTime(moment: Moment, timeZone?: string): string {
	if (invalid(moment)) return DASH;
	return `${formatDate(moment, timeZone)}, ${formatTime(moment, timeZone)}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const shortDate = (moment: Date, withYear: boolean, timeZone?: string) =>
	writeDate(moment, {
		day: "numeric",
		month: "short",
		...(withYear ? { year: "numeric" } : {}),
		timeZone,
	});

/** "14 Dec": a day without the year, for chart axes and short lists of the last weeks. */
export function formatShortDate(moment: Moment, timeZone?: string): string {
	if (invalid(moment)) return DASH;
	return shortDate(at(moment), false, timeZone);
}

/** "Sat": the day of the week alone, for the next few days. */
export function formatWeekday(moment: Moment, timeZone?: string): string {
	if (invalid(moment)) return DASH;
	return writeDate(at(moment), { weekday: "short", timeZone });
}

/** "14 Dec 04:01": day and time without the year, for chart axes over days and logs of the last weeks. */
export function formatShortDateTime(moment: Moment, timeZone?: string): string {
	if (invalid(moment)) return DASH;
	return `${formatShortDate(moment, timeZone)} ${formatTime(moment, timeZone)}`;
}

/** "Sun 04:01": the weekday and the time, for a chart axis over a week. */
export function formatWeekdayTime(moment: Moment, timeZone?: string): string {
	if (invalid(moment)) return DASH;
	return `${formatWeekday(moment, timeZone)} ${formatTime(moment, timeZone)}`;
}

/** "Sun 25 Oct": a day of the last weeks, with its weekday. */
export function formatWeekdayDate(moment: Moment, timeZone?: string): string {
	if (invalid(moment)) return DASH;
	return `${formatWeekday(moment, timeZone)} ${formatShortDate(moment, timeZone)}`;
}

/** "14:05:09": the running clock of a named zone, 24-hour while the time is "Automatic". */
export function formatZoneClock(moment: Moment, timeZone: string): string {
	if (invalid(moment)) return DASH;
	return regional.time === "auto"
		? formatter("en-GB", {
				timeZone,
				hour: "2-digit",
				minute: "2-digit",
				second: "2-digit",
				hourCycle: "h23",
			}).format(at(moment))
		: writeTime(at(moment), timeZone, true);
}

/** "Fri 18 Dec 2026, 14:05" in a named zone; each half is in the owner's form once one is chosen. */
export function formatZoneDateTime(moment: Moment, timeZone: string): string {
	if (invalid(moment)) return DASH;
	const date = at(moment);
	const options = {
		timeZone,
		weekday: "short",
		day: "numeric",
		month: "short",
		year: "numeric",
	} as const;
	const part = partsOf(date, options);
	const day =
		regional.date === "auto"
			? `${part.weekday} ${part.day} ${part.month} ${part.year}`
			: writeDate(date, options);
	const time =
		regional.time === "auto"
			? formatter("en-GB", {
					timeZone,
					hour: "2-digit",
					minute: "2-digit",
					hourCycle: "h23",
				}).format(date)
			: writeTime(date, timeZone);
	return `${day}, ${time}`;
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
 * Words of a day ("2026-12-24") for the titles of a calendar, and for days named inside an English sentence. While the
 * date is "Automatic" it has a fixed locale: these texts are put together in the order of the app's English, which another
 * locale's words would not fit.
 */
export const calendarWords = (
	day: string,
	options: Pick<
		Intl.DateTimeFormatOptions,
		"weekday" | "day" | "month" | "year"
	>,
): string => {
	const noon = noonOf(day);
	return Number.isNaN(noon)
		? DASH
		: writeDate(new Date(noon), { ...options, timeZone: "UTC" }, "en-GB");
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
	const day = writeDate(
		date,
		{ weekday: "short", day: "numeric", month: "short" },
		locale,
	);
	return `${day} ${writeTime(date, undefined, false, locale)}`;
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
