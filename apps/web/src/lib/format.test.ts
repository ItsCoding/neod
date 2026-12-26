import { describe, expect, it } from "vitest";
import {
	calendarDay,
	calendarWords,
	formatBytes,
	formatDate,
	formatDateTime,
	formatDayClock,
	formatRange,
	formatShortDate,
	formatShortDateTime,
	formatTime,
	formatWeekdayTime,
	zoneParts,
} from "./format";

describe("formatBytes (base 1000)", () => {
	it.each([
		[0, "0 B"],
		[999, "999 B"],
		[1_000, "1 kB"],
		[1_500, "1.5 kB"],
		[12_345, "12 kB"],
		[200_000_000, "200 MB"],
		[1_500_000_000, "1.5 GB"],
		[24_000_000_000, "24 GB"],
		[999_900_000, "1 GB"],
		[2_500_000_000_000, "2.5 TB"],
	])("%d is %s", (bytes, text) => {
		expect(formatBytes(bytes)).toBe(text);
	});

	it("is a dash without a value", () => {
		expect(formatBytes(null)).toBe("—");
		expect(formatBytes(undefined)).toBe("—");
		expect(formatBytes(Number.NaN)).toBe("—");
	});
});

describe("dates and times follow the browser's locale", () => {
	const at = new Date(2026, 11, 14, 4, 1).getTime();

	it("formatDate carries day, month and year", () => {
		expect(formatDate(at)).toBe(
			new Date(at).toLocaleDateString(undefined, {
				day: "numeric",
				month: "short",
				year: "numeric",
			}),
		);
		expect(formatDate(at)).toMatch(/2026/);
	});

	it("formatTime carries hours and minutes", () => {
		expect(formatTime(at)).toMatch(/4:01|04:01/);
	});

	it("formatDateTime joins both", () => {
		expect(formatDateTime(at)).toBe(`${formatDate(at)}, ${formatTime(at)}`);
	});
});

describe("formatRange", () => {
	const start = new Date(2026, 11, 14, 4, 1).getTime();
	const HOUR = 3_600_000;

	it("is two times within a day", () => {
		const text = formatRange(start, start + HOUR);
		expect(text).toBe(`${formatTime(start)} – ${formatTime(start + HOUR)}`);
		expect(text).not.toMatch(/Dec/);
	});

	it("adds the date once the span reaches 24 hours", () => {
		const end = start + 24 * HOUR;
		const text = formatRange(start, end);
		expect(text).toContain(formatTime(start));
		expect(text).toContain(
			new Date(start).toLocaleDateString(undefined, {
				day: "numeric",
				month: "short",
			}),
		);
		expect(text).toContain(
			new Date(end).toLocaleDateString(undefined, {
				day: "numeric",
				month: "short",
			}),
		);
	});

	it("stays without dates just under 24 hours", () => {
		expect(formatRange(start, start + 24 * HOUR - 60_000)).not.toMatch(
			/\d{1,2}\s?[A-Za-z]{3}/,
		);
	});

	it("adds the year when the ends are in different years", () => {
		const dec = new Date(2026, 11, 31, 22, 0).getTime();
		const jan = new Date(2027, 0, 2, 22, 0).getTime();
		const text = formatRange(dec, jan);
		expect(text).toContain("2026");
		expect(text).toContain("2027");
	});
});

describe("short dates for chart axes", () => {
	const at = new Date(2026, 11, 14, 4, 1).getTime();

	it("formatShortDate has no year", () => {
		expect(formatShortDate(at)).toMatch(/14/);
		expect(formatShortDate(at)).not.toMatch(/2026/);
	});

	it("formatShortDateTime is the day without the year, then the time", () => {
		expect(formatShortDateTime(at)).toBe(
			`${formatShortDate(at)} ${formatTime(at)}`,
		);
		expect(formatShortDateTime(at)).not.toMatch(/2026/);
	});

	it("formatWeekdayTime is the weekday, then the time", () => {
		expect(formatWeekdayTime(at, "UTC")).toMatch(/^\w+ /);
		expect(formatWeekdayTime(at, "UTC")).toContain(formatTime(at, "UTC"));
	});

	it("formatDayClock names the weekday, the day and the time", () => {
		expect(formatDayClock(new Date(2026, 9, 25, 18, 42), "en-GB")).toBe(
			"Sun 25 Oct 18:42",
		);
	});
});

describe("formatters are built once", () => {
	it("repeated calls reuse one Intl.DateTimeFormat per options and zone", () => {
		const Real = Intl.DateTimeFormat;
		let built = 0;
		class Counting extends Real {
			constructor(...args: ConstructorParameters<typeof Real>) {
				super(...args);
				built += 1;
			}
		}
		Intl.DateTimeFormat = Counting as typeof Intl.DateTimeFormat;
		try {
			// A zone no other test uses, so the first call must build and the rest must not.
			const zone = "Pacific/Auckland";
			const first = formatTime(1_800_000_000_000, zone);
			const built1 = built;
			expect(built1).toBe(1);
			for (let i = 0; i < 500; i += 1)
				expect(formatTime(1_800_000_000_000 + i * 60_000, zone)).toMatch(/\d/);
			expect(formatTime(1_800_000_000_000, zone)).toBe(first);
			expect(built).toBe(built1);
			// Another zone builds one more.
			formatTime(1_800_000_000_000, "Asia/Tokyo");
			expect(built).toBe(built1 + 1);
		} finally {
			Intl.DateTimeFormat = Real;
		}
	});
});

describe("a bad timestamp", () => {
	it("reads as a dash instead of throwing", () => {
		const good = 1_800_000_000_000;
		for (const bad of [Number.NaN, new Date(Number.NaN)]) {
			expect(formatDate(bad)).toBe("—");
			expect(formatTime(bad, "Europe/Berlin", true)).toBe("—");
			expect(formatDateTime(bad)).toBe("—");
			expect(formatShortDate(bad)).toBe("—");
			expect(formatShortDateTime(bad)).toBe("—");
			expect(formatWeekdayTime(bad)).toBe("—");
			expect(formatDayClock(bad, "en-GB")).toBe("—");
			expect(formatRange(bad, good)).toBe("—");
			expect(formatRange(good, bad)).toBe("—");
		}
	});
});

describe("calendarDay", () => {
	const at = Date.UTC(2026, 11, 31, 23, 30);

	it("is the day of the calendar in the given zone", () => {
		expect(calendarDay(at, "UTC")).toBe("2026-12-31");
		expect(calendarDay(at, "Europe/Berlin")).toBe("2027-01-01");
	});

	it("is empty for a timestamp that is none", () => {
		expect(calendarDay(Number.NaN, "UTC")).toBe("");
	});
});

describe("calendarWords", () => {
	it("words a day in the app's English, with the year when asked for", () => {
		expect(
			calendarWords("2026-12-24", { month: "long", year: "numeric" }),
		).toBe("December 2026");
		expect(calendarWords("2026-12-24", { weekday: "long" })).toBe("Thursday");
	});

	it("is a dash for a day that is none", () => {
		expect(calendarWords("", { month: "long" })).toBe("—");
	});
});

describe("zoneParts", () => {
	const at = Date.UTC(2026, 11, 22, 18, 15, 42);

	it("reads a moment on the clock of the given zone, to the minute", () => {
		// +05:45: midnight there, and the 23rd already
		expect(zoneParts(at, "Asia/Kathmandu")).toEqual({
			day: 23,
			minutes: 0,
			offsetMs: 345 * 60_000,
		});
		expect(zoneParts(at, "UTC")).toEqual({
			day: 22,
			minutes: 18 * 60 + 15,
			offsetMs: 0,
		});
	});
});
