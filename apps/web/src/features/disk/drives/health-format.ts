import {
	type DriveDay,
	type DriveHealthView,
	formatWritten,
	LIFE_IDLE_BYTES_PER_DAY,
} from "@neo/shared";
import {
	calendarDay,
	formatDate,
	formatShortDate,
	formatTime,
} from "@/lib/format";

// The words of the numbers of Disk > Drives. The sentences about a drive's health come from the server (`text`,
// `estimate.basis`); nothing here judges a drive.

const DAY_MS = 86_400_000;

/** `2026-12-20`, a day as the server writes it, as "20 Dec". */
export const dayWords = (day: string): string =>
	formatShortDate(Date.parse(day), "UTC");

/** "today at 14:05", "yesterday at 21:40", "on 20 Dec at 14:05". */
export function whenText(at: number, timeZone: string | undefined): string {
	const days =
		(Date.parse(calendarDay(Date.now(), timeZone)) -
			Date.parse(calendarDay(at, timeZone))) /
		DAY_MS;
	const time = formatTime(at, timeZone);
	if (days === 0) return `today at ${time}`;
	if (days === 1) return `yesterday at ${time}`;
	return `on ${formatShortDate(at, timeZone)} at ${time}`;
}

/** The date of `at` as "20 Dec", with the year when it is another one. */
export function dateText(at: number, timeZone: string | undefined): string {
	const year = (moment: number) => calendarDay(moment, timeZone).slice(0, 4);
	return year(at) === year(Date.now())
		? formatShortDate(at, timeZone)
		: formatDate(at, timeZone);
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** How long a drive has been on: "1 year 2 months", "3 months", "12 days". */
export function poweredOnText(hours: number): string {
	const months = Math.floor(hours / 730.5);
	if (months >= 12)
		return `${plural(Math.floor(months / 12), "year")} ${plural(months % 12, "month")}`;
	if (months >= 1) return plural(months, "month");
	if (hours >= 24) return plural(Math.floor(hours / 24), "day");
	return plural(hours, "hour");
}

/**
 * "Passed, about 20 Dec". The drive counts the hours it was on, not the date: the date holds for a drive that was on since.
 * Null when the drive keeps no log.
 */
export function selfTestText(
	view: DriveHealthView,
	timeZone: string | undefined,
): string | null {
	const facts = view.facts;
	const test = facts?.selfTest ?? null;
	if (facts === null || test === null) return null;
	if (test === "never") return "Never run";
	const word = test.passed ? "Passed" : "Failed";
	if (
		test.atHours === null ||
		facts.powerOnHours === null ||
		view.readAt === null
	)
		return word;
	const ran =
		view.readAt - Math.max(0, facts.powerOnHours - test.atHours) * 3_600_000;
	// hours no drive has been on (a wrong answer of a drive or a box) give no date
	if (ran < 0) return word;
	return `${word}, about ${dateText(ran, timeZone)}`;
}

/** The "From the drive" list: only what the drive says. */
export function driveFacts(
	view: DriveHealthView,
	timeZone: string | undefined,
): { k: string; value: string }[] {
	const facts = view.facts;
	if (facts === null || view.health === "nodata") return [];
	// 198 and 187 count some of the same, so the larger one and not the sum
	const ata = [facts.uncorrectable, facts.reportedUncorrectable].filter(
		(n) => n !== null,
	);
	const errors =
		facts.mediaErrors ?? (ata.length > 0 ? Math.max(...ata) : null);
	const rows: [string, string | null][] = [
		[
			"Powered on",
			facts.powerOnHours === null ? null : poweredOnText(facts.powerOnHours),
		],
		[
			"Power cycles",
			facts.powerCycles === null ? null : String(facts.powerCycles),
		],
		["Failed reads and writes", errors === null ? null : String(errors)],
		[
			"Spare space left",
			facts.sparePercent === null ? null : `${facts.sparePercent} %`,
		],
		["Last self-test", selfTestText(view, timeZone)],
	];
	return rows.flatMap(([k, value]) => (value === null ? [] : [{ k, value }]));
}

/** "about 40 GB", "about 48 GB": a size neod counted, which is never exact. */
export function aboutWritten(bytes: number): string {
	const size = formatWritten(bytes);
	return size.startsWith("under") || bytes <= 0 ? size : `about ${size}`;
}

/** The word of the tile "Written per day"; null: no full day is counted yet. */
export function perDayText(view: DriveHealthView): string | null {
	const rate = view.bytesPerDay;
	if (rate === null || view.fullDays === 0) return null;
	if (rate < LIFE_IDLE_BYTES_PER_DAY) return "Nothing";
	// whole GB from 10 GB on
	return aboutWritten(rate >= 10e9 ? Math.round(rate / 1e9) * 1e9 : rate);
}

/** "Today so far", "Yesterday", "22 Dec". */
export function barName(days: readonly DriveDay[], i: number): string {
	if (i === days.length - 1) return "Today so far";
	if (i === days.length - 2) return "Yesterday";
	return dayWords(days[i]?.day ?? "");
}

export const writtenText = (day: DriveDay | undefined): string =>
	day?.writtenBytes === null || day === undefined
		? "not counted"
		: formatWritten(day.writtenBytes);

/** The top of the chart's scale: a round number at or above `value`. */
export function niceMax(value: number): number {
	const power = 10 ** Math.floor(Math.log10(value));
	for (const m of [1, 2, 3, 4, 6, 8, 10])
		if (value <= m * power) return m * power;
	return 10 * power;
}
