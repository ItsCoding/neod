import { instantOf } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { fakeEntry } from "../fake-db-api";
import {
	calendarOrder,
	cutLanes,
	firstDayOfWeek,
	layoutWeek,
	movedBy,
	periodTitle,
	rangeOf,
	stepAnchor,
} from "./calendar-model";

const DUE = "due000000001";
const ZONE = "Europe/Berlin";

const on = (title: string, start: string, end?: string, sort = "a1") =>
	fakeEntry(
		title,
		{ [DUE]: { time: false, start, ...(end ? { end } : {}) } },
		sort,
	);

describe("the week", () => {
	it("starts as the language says", () => {
		expect(firstDayOfWeek("de-DE")).toBe(1);
		expect(firstDayOfWeek("en-US")).toBe(7);
		expect(firstDayOfWeek("nonsense value")).toBe(1);
	});
});

describe("the days shown", () => {
	it("a month is shown in whole weeks", () => {
		const range = rangeOf("2026-12-24", "month", 1);
		expect([range.from, range.to, range.weeks.length]).toEqual([
			"2026-11-30",
			"2027-01-03",
			5,
		]);
		expect(rangeOf("2026-12-24", "month", 7).from).toBe("2026-11-29");
		expect(rangeOf("2027-02-10", "month", 1).weeks).toHaveLength(4);
		expect(rangeOf("2027-08-10", "month", 1).weeks).toHaveLength(6);
	});

	it("a week is the one of the day", () => {
		const range = rangeOf("2026-12-24", "week", 1);
		expect([range.from, range.to]).toEqual(["2026-12-21", "2026-12-27"]);
	});

	it("is named, also over the end of a month and a year", () => {
		expect(periodTitle("2026-12-24", "month", 1)).toBe("Dec 2026");
		expect(periodTitle("2026-12-24", "week", 1)).toBe("21 – 27 Dec 2026");
		expect(periodTitle("2026-09-30", "week", 1)).toBe("28 Sept – 4 Oct 2026");
		expect(periodTitle("2026-12-31", "week", 1)).toBe(
			"28 Dec 2026 – 3 Jan 2027",
		);
	});

	it("goes back and forth without skipping a short month", () => {
		expect(stepAnchor("2027-01-31", "month", 1)).toBe("2027-02-01");
		expect(stepAnchor("2027-01-01", "month", -1)).toBe("2026-12-01");
		expect(stepAnchor("2026-12-24", "week", 1)).toBe("2026-12-31");
	});
});

describe("the entries of a week", () => {
	const week = rangeOf("2026-12-24", "week", 1).weeks[0] as string[];

	it("span their days, also over the edges of the week", () => {
		const placed = layoutWeek(
			week,
			calendarOrder(
				[
					on("Before", "2026-12-19", "2026-12-22"),
					on("Inside", "2026-12-22"),
					on("After", "2026-12-26", "2027-01-05"),
					on("Not here", "2026-12-28"),
				],
				DUE,
				ZONE,
			),
		);
		expect(
			placed.map((p) => [p.entry.title, p.col, p.span, p.lane, p.from, p.to]),
		).toEqual([
			["Before", 0, 2, 0, true, false],
			["Inside", 1, 1, 1, false, false],
			["After", 5, 2, 0, false, true],
		]);
	});

	it("keeps the longer one on top, then the time", () => {
		const at = (title: string, time: string) =>
			fakeEntry(
				title,
				{
					[DUE]: {
						time: true,
						start: instantOf("2026-12-22", time, ZONE),
					},
				},
				"a1",
			);
		const order = calendarOrder(
			[
				at("Noon", "12:00"),
				at("Morning", "08:00"),
				on("Day", "2026-12-22"),
				on("Long", "2026-12-22", "2026-12-23"),
			],
			DUE,
			ZONE,
		);
		expect(order.map((o) => o.entry.title)).toEqual([
			"Long",
			"Day",
			"Morning",
			"Noon",
		]);
	});

	it("more than fit leave room for the number of the rest", () => {
		const items = calendarOrder(
			[1, 2, 3, 4, 5].map((n) =>
				on(`E${n}`, "2026-12-22", undefined, `a${n}`),
			),
			DUE,
			ZONE,
		);
		const cut = cutLanes(layoutWeek(week, items), 3);
		expect(cut.shown.map((p) => p.entry.title)).toEqual(["E1", "E2"]);
		expect(cut.more).toEqual([0, 3, 0, 0, 0, 0, 0]);
		expect(cutLanes(layoutWeek(week, items.slice(0, 3)), 3).more[1]).toBe(0);
	});
});

describe("moving an entry", () => {
	it("moves start and end by whole days", () => {
		expect(
			movedBy(
				{ time: false, start: "2026-12-30", end: "2027-01-02" },
				3,
				ZONE,
			),
		).toEqual({ time: false, start: "2027-01-02", end: "2027-01-05" });
	});

	it("keeps the time of day over a change of the clock", () => {
		// Berlin goes to summer time on 28 March 2027.
		const value = {
			time: true as const,
			start: instantOf("2027-03-27", "09:30", ZONE),
			end: instantOf("2027-03-27", "11:00", ZONE),
		};
		expect(movedBy(value, 2, ZONE)).toEqual({
			time: true,
			start: instantOf("2027-03-29", "09:30", ZONE),
			end: instantOf("2027-03-29", "11:00", ZONE),
		});
	});

	it("never ends before it starts", () => {
		// 02:30 is not there on 28 March: it counts as 03:30, after an end of 03:00.
		const moved = movedBy(
			{
				time: true,
				start: instantOf("2027-03-27", "02:30", ZONE),
				end: instantOf("2027-03-27", "03:00", ZONE),
			},
			1,
			ZONE,
		);
		expect(Number(moved.end)).toBeGreaterThanOrEqual(Number(moved.start));
	});
});
