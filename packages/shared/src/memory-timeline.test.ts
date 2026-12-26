import { describe, expect, test } from "vitest";
import {
	clockIn,
	dayIn,
	dayOf,
	dayStartIn,
	MemoryZone,
	weekStartOf,
} from "./memory-timeline.js";

const utc = (text: string) => Date.parse(`${text}Z`);

describe("days of a time zone", () => {
	test("00:30 of a Monday in Europe is Monday there and Sunday in UTC", () => {
		const at = utc("2026-12-20T23:30:00");
		expect(dayIn(at, "Europe/Berlin", 0)).toBe("2026-12-21");
		expect(dayIn(at, "UTC", 0)).toBe("2026-12-20");
		expect(dayIn(at, "Europe/Berlin", 4)).toBe("2026-12-20");
		expect(clockIn(at, "Europe/Berlin")).toMatchObject({
			hour: 0,
			minute: 30,
		});
	});

	test("a day starts when the zone's clock says so, also where the clock moves", () => {
		expect(dayStartIn("2026-12-21", "Europe/Berlin", 0)).toBe(
			utc("2026-12-20T23:00:00"),
		);
		expect(dayStartIn("2026-12-21", "Europe/Berlin", 4)).toBe(
			utc("2026-12-21T03:00:00"),
		);
		expect(dayStartIn("2026-03-29", "Europe/Berlin", 0)).toBe(
			utc("2026-03-28T23:00:00"),
		);
		expect(dayStartIn("2026-03-30", "Europe/Berlin", 0)).toBe(
			utc("2026-03-29T22:00:00"),
		);
		expect(dayStartIn("2026-12-21", "Asia/Kathmandu", 0)).toBe(
			utc("2026-12-20T18:15:00"),
		);
	});

	test.each([
		// the clock jumps over midnight here: the day starts where the jump lands
		["America/Santiago", "2026-09-06"],
		["America/Havana", "2026-03-08"],
		["Atlantic/Azores", "2026-03-29"],
		// and here midnight comes twice: the day starts at the first
		["America/Havana", "2026-11-01"],
	])("in %s the day %s starts in itself", (zone, day) => {
		for (const ends of [0, 4]) {
			const start = dayStartIn(day, zone, ends);
			expect(dayIn(start, zone, ends)).toBe(day);
			expect(dayIn(start - 60_000, zone, ends) < day).toBe(true);
		}
	});

	test("the hour before the day ends is the day before, also when the clock was set back", () => {
		// 03:30 in Berlin on the day the clock went back from 03:00 to 02:00
		const at = utc("2026-10-25T02:30:00");
		expect(dayIn(at, "Europe/Berlin", 4)).toBe("2026-10-24");
		expect(dayIn(at + 3_600_000, "Europe/Berlin", 4)).toBe("2026-10-25");
	});

	test("only a time zone's name is taken", () => {
		expect(MemoryZone.safeParse("America/New_York").success).toBe(true);
		for (const bad of ["Mars/Olympus", "", "x".repeat(65)])
			expect(MemoryZone.safeParse(bad).success).toBe(false);
	});
});

// Local times: `dayOf` counts in the zone of whoever calls it.
const local = (y: number, m: number, d: number, h: number, min = 0) =>
	new Date(y, m - 1, d, h, min).getTime();

describe("dayOf", () => {
	test("01:30 belongs to the day before when the day ends at 04:00", () => {
		const at = local(2026, 12, 24, 1, 30);
		expect(dayOf(at, 0)).toBe("2026-12-24");
		expect(dayOf(at, 4)).toBe("2026-12-23");
		expect(dayOf(local(2026, 12, 24, 4), 4)).toBe("2026-12-24");
		expect(dayOf(local(2027, 1, 1, 3, 59), 4)).toBe("2026-12-31");
	});

	test("across a change of clock days stay days", () => {
		// The last Sundays of March and October, when the clock moves in much of the world.
		for (const [y, m, d] of [
			[2026, 3, 29],
			[2026, 10, 25],
		] as const) {
			const want = `${y}-${String(m).padStart(2, "0")}-${d}`;
			expect(dayOf(local(y, m, d, 4), 4)).toBe(want);
			expect(dayOf(local(y, m, d, 23, 59), 4)).toBe(want);
		}
	});
});

describe("dayOf where the clock is set back", () => {
	test("03:30 of that night is still the day before, when a day ends at 04:00", () => {
		const zone = process.env.TZ;
		process.env.TZ = "Europe/Berlin";
		try {
			expect(dayOf(utc("2026-10-25T02:30:00"), 4)).toBe("2026-10-24");
		} finally {
			if (zone === undefined) delete process.env.TZ;
			else process.env.TZ = zone;
		}
	});
});

describe("weekStartOf", () => {
	test("is the Monday, or the Sunday", () => {
		// 2026-12-24 is a Thursday, 2026-12-27 a Sunday.
		expect(weekStartOf("2026-12-24", 1)).toBe("2026-12-21");
		expect(weekStartOf("2026-12-24", 0)).toBe("2026-12-20");
		expect(weekStartOf("2026-12-27", 1)).toBe("2026-12-21");
		expect(weekStartOf("2026-12-27", 0)).toBe("2026-12-27");
		expect(weekStartOf("2027-01-01", 1)).toBe("2026-12-28");
	});
});
