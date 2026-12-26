import { describe, expect, it } from "vitest";
import type { Regional } from "./desktop-prefs.js";
import { utcDay, utcTime } from "./utc-words.js";

const AT = Date.UTC(2026, 0, 5, 21, 7, 59);
const form = (date: Regional["date"], time: Regional["time"]) => ({
	date,
	time,
});

describe("a moment in a sentence the server writes (UTC)", () => {
	it("is the ISO day and the 24-hour clock while both are Automatic", () => {
		expect(utcDay(AT, form("auto", "auto"))).toBe("2026-01-05");
		expect(utcTime(AT, form("auto", "auto"))).toBe("21:07");
	});

	it.each([
		["dmy", "5 Jan 2026"],
		["mdy", "Jan 5, 2026"],
		["iso", "2026-01-05"],
	] as const)("writes the day as %s", (date, text) => {
		expect(utcDay(AT, form(date, "auto"))).toBe(text);
	});

	it.each([
		["dmy", "en-GB"],
		["mdy", "en-US"],
	] as const)("names each month in %s as the panel does", (date, locale) => {
		const panel = new Intl.DateTimeFormat(locale, {
			day: "numeric",
			month: "short",
			year: "numeric",
			timeZone: "UTC",
		});
		for (let month = 0; month < 12; month += 1) {
			const at = Date.UTC(2026, month, 14);
			expect(utcDay(at, form(date, "auto"))).toBe(panel.format(at));
		}
	});

	it("writes the time as chosen", () => {
		expect(utcTime(AT, form("auto", "24h"))).toBe("21:07");
		expect(utcTime(AT, form("auto", "12h"))).toBe("9:07 PM");
		expect(utcTime(Date.UTC(2026, 0, 5, 0, 30), form("auto", "12h"))).toBe(
			"12:30 AM",
		);
	});
});
