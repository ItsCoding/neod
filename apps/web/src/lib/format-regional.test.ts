// The owner's date and time format (Settings > Date, time & name): every date the panel writes goes through `lib/format`, so
// each form is held to it here. "Automatic" is what the panel wrote before there was a choice.

import type { Regional } from "@neo/shared";
import { afterEach, describe, expect, it } from "vitest";
import "@/test/locale-en-gb";
import {
	calendarWords,
	formatClock,
	formatDate,
	formatDateTime,
	formatDayClock,
	formatDayRange,
	formatPlainDay,
	formatRange,
	formatShortDate,
	formatShortDateTime,
	formatTime,
	formatWeekday,
	formatWeekdayDate,
	formatWeekdayTime,
	formatZoneClock,
	formatZoneDateTime,
	setRegional,
} from "./format";

const regional = (date: Regional["date"], time: Regional["time"]) =>
	setRegional({ date, time });

/** AM and PM are set apart by a narrow space in newer ICU. */
const plain = (text: string) => text.replace(/\s/g, " ");

// 2026-12-18 13:05:09 UTC, a Friday
const AT = Date.UTC(2026, 11, 18, 13, 5, 9);
const Z = "Europe/Berlin";

afterEach(() => setRegional(undefined));

describe("Automatic", () => {
	it("is what the panel wrote before there was a choice", () => {
		expect(formatDate(AT, Z)).toBe("18 Dec 2026");
		expect(formatTime(AT, Z)).toBe("14:05");
		expect(formatTime(AT, Z, true)).toBe("14:05:09");
		expect(formatDateTime(AT, Z)).toBe("18 Dec 2026, 14:05");
		expect(formatShortDate(AT, Z)).toBe("18 Dec");
		expect(formatShortDateTime(AT, Z)).toBe("18 Dec 14:05");
		expect(formatWeekday(AT, Z)).toBe("Fri");
		expect(formatWeekdayDate(AT, Z)).toBe("Fri 18 Dec");
		expect(formatWeekdayTime(AT, Z)).toBe("Fri 14:05");
		expect(formatClock("04:00")).toBe("04:00");
		expect(formatZoneClock(AT, Z)).toBe("14:05:09");
		expect(formatZoneDateTime(AT, Z)).toBe("Fri 18 Dec 2026, 14:05");
		expect(calendarWords("2026-12-18", { day: "numeric", month: "long" })).toBe(
			"18 December",
		);
		expect(
			formatPlainDay(
				"2026-12-18",
				{ day: "numeric", month: "short" },
				() => "as it was",
			),
		).toBe("as it was");
		expect(formatDayRange("2026-12-14", "2026-12-20", () => "as it was")).toBe(
			"as it was",
		);
	});
});

describe.each([
	[
		"dmy",
		{
			date: "18 Dec 2026",
			short: "18 Dec",
			weekdayDate: "Fri 18 Dec",
			long: "18 December",
		},
	],
	[
		"mdy",
		{
			date: "Dec 18, 2026",
			short: "Dec 18",
			weekdayDate: "Fri Dec 18",
			long: "December 18",
		},
	],
	[
		"iso",
		{
			date: "2026-12-18",
			short: "12-18",
			weekdayDate: "Fri 12-18",
			long: "12-18",
		},
	],
] as const)("date form %s", (form, say) => {
	it("writes every date in it, and leaves the time to the browser", () => {
		regional(form, "auto");
		expect(formatDate(AT, Z)).toBe(say.date);
		expect(formatDateTime(AT, Z)).toBe(`${say.date}, 14:05`);
		expect(formatShortDate(AT, Z)).toBe(say.short);
		expect(formatShortDateTime(AT, Z)).toBe(`${say.short} 14:05`);
		expect(formatWeekdayDate(AT, Z)).toBe(say.weekdayDate);
		expect(formatWeekdayTime(AT, Z)).toBe("Fri 14:05");
		// no zone here: the hour is the test machine's
		expect(formatDayClock(AT, "de-DE")).toMatch(/\d\d:05$/);
		expect(calendarWords("2026-12-18", { day: "numeric", month: "long" })).toBe(
			say.long,
		);
		expect(
			formatPlainDay(
				"2026-12-18",
				{ day: "numeric", month: "short", year: "numeric" },
				() => "as it was",
			),
		).toBe(say.date);
	});

	it("keeps words where there is no day of the month", () => {
		regional(form, "auto");
		expect(calendarWords("2026-12-18", { weekday: "long" })).toBe("Friday");
		expect(
			calendarWords("2026-12-18", { month: "long", year: "numeric" }),
		).toBe("December 2026");
	});

	it("is the zone's own day", () => {
		regional(form, "auto");
		// past midnight in Berlin, not yet in UTC
		const late = Date.UTC(2026, 11, 17, 23, 30);
		expect(formatDate(late, Z)).toBe(say.date);
	});
});

describe("the menu bar clock", () => {
	it("writes the day in the chosen form", () => {
		regional("mdy", "24h");
		expect(formatDayClock(AT, "de-DE")).toMatch(/^Fri, Dec 18 \d\d:05$/);
		regional("iso", "24h");
		expect(formatDayClock(AT)).toMatch(/^Fri 12-18 \d\d:05$/);
	});
});

describe("time forms", () => {
	it("12-hour", () => {
		regional("auto", "12h");
		expect(plain(formatTime(AT, Z))).toBe("2:05 PM");
		expect(plain(formatTime(AT, Z, true))).toBe("2:05:09 PM");
		expect(plain(formatDateTime(AT, Z))).toBe("18 Dec 2026, 2:05 PM");
		expect(plain(formatZoneClock(AT, Z))).toBe("2:05:09 PM");
		expect(plain(formatZoneDateTime(AT, Z))).toBe("Fri 18 Dec 2026, 2:05 PM");
		expect(formatClock("00:00")).toBe("12:00 AM");
		expect(formatClock("04:30")).toBe("4:30 AM");
		expect(formatClock("12:00")).toBe("12:00 PM");
		expect(formatClock("23:59")).toBe("11:59 PM");
	});

	it("24-hour", () => {
		regional("auto", "24h");
		expect(formatTime(Date.UTC(2026, 11, 17, 23, 5), Z)).toBe("00:05");
		expect(formatClock("04:30")).toBe("04:30");
	});

	it("writes the space before AM and PM as the server's sentences do", () => {
		regional("auto", "12h");
		for (const text of [
			formatTime(AT, Z),
			formatDateTime(AT, Z),
			formatZoneClock(AT, Z),
			formatZoneDateTime(AT, Z),
		])
			expect(text).not.toMatch(/\u202f/);
	});

	it("leaves a text that is no time as it is", () => {
		regional("auto", "12h");
		for (const text of ["", "soon", "24:00", "4:30", "04:30:00"])
			expect(formatClock(text)).toBe(text);
	});
});

describe("a range", () => {
	it("is written in the chosen forms", () => {
		const from = new Date(2026, 11, 17, 4, 1);
		const to = new Date(2026, 11, 18, 5, 1);
		regional("mdy", "24h");
		expect(formatRange(from, to)).toBe("Dec 17 04:01 – Dec 18 05:01");
		regional("iso", "24h");
		expect(formatRange(from, to)).toBe("12-17 04:01 – 12-18 05:01");
	});

	it("of days", () => {
		const auto = () => "as it was";
		regional("dmy", "auto");
		expect(formatDayRange("2026-12-14", "2026-12-20", auto)).toBe("as it was");
		regional("mdy", "auto");
		expect(formatDayRange("2026-12-14", "2026-12-20", auto)).toBe(
			"Dec 14 – 20, 2026",
		);
		expect(formatDayRange("2026-11-30", "2026-12-06", auto)).toBe(
			"Nov 30 – Dec 6, 2026",
		);
		expect(formatDayRange("2026-12-28", "2027-01-03", auto)).toBe(
			"Dec 28, 2026 – Jan 3, 2027",
		);
		regional("iso", "auto");
		expect(formatDayRange("2026-12-28", "2027-01-03", auto)).toBe(
			"2026-12-28 – 2027-01-03",
		);
	});
});
