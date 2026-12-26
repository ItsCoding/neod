import { describe, expect, it } from "vitest";
import { applyAll, convertValue, dbState } from "./index.js";
import { queryEntries } from "./notes-db-query.js";
import {
	asReminder,
	DB_DAY_TIME,
	dbReminderColumn,
	dueInstant,
	nextOccurrence,
	remindAt,
	reminderText,
	reminderValueText,
	remindKey,
	repeatWords,
} from "./notes-db-reminder.js";
import type { DbColumn, DbEntry, DbSchema } from "./notes-db-types.js";
import { asDate, checkValue, valueText } from "./notes-db-value.js";
import { instantOf, isoInZone } from "./notes-db-zone.js";

const zone = "Europe/Berlin";
const day = (start: string, end?: string) => ({
	time: false as const,
	start,
	...(end ? { end } : {}),
});
const at = (d: string, t: string) => instantOf(d, t, zone);
const timed = (d: string, t: string) => ({
	time: true as const,
	start: at(d, t),
});
const next = (
	due: Parameters<typeof nextOccurrence>[0]["due"],
	repeat: unknown,
	doneDay: string,
	remind?: unknown,
) =>
	nextOccurrence({
		due,
		value: { repeat, ...(remind ? { remind } : {}) },
		doneAt: at(doneDay, "12:00"),
		timeZone: zone,
	});
const nextDay = (due: string, repeat: unknown, doneDay = due) => {
	const found = next(day(due), repeat, doneDay);
	return found ? (found.due.start as string) : null;
};

describe("the next date of a repeat", () => {
	it("is the first of the rule after the due date and not before today", () => {
		const daily = { every: "day", from: "due" };
		expect(nextDay("2027-03-10", daily)).toBe("2027-03-11");
		// done early
		expect(nextDay("2027-03-10", daily, "2027-03-01")).toBe("2027-03-11");
		// overdue for weeks: one, today
		expect(nextDay("2027-03-10", daily, "2027-04-02")).toBe("2027-04-02");
		const weekly = { every: "week", from: "due" };
		expect(nextDay("2027-03-10", weekly)).toBe("2027-03-17");
		expect(nextDay("2027-03-10", weekly, "2027-04-02")).toBe("2027-04-07");
		expect(nextDay("2027-03-10", weekly, "2027-03-31")).toBe("2027-03-31");
	});

	it("takes the chosen weekdays", () => {
		// 2027-03-11 is a Thursday; 4 = Thursday, 7 = Sunday
		const rule = { every: "week", days: [4, 7], from: "due" };
		expect(nextDay("2027-03-11", rule)).toBe("2027-03-14");
		expect(nextDay("2027-03-14", rule)).toBe("2027-03-18");
		expect(nextDay("2027-03-11", rule, "2027-04-02")).toBe("2027-04-04");
		expect(nextDay("2027-03-11", { ...rule, days: [] })).toBe("2027-03-18");
	});

	it("keeps the day of the month over shorter months", () => {
		const rule = { every: "month", day: 31, from: "due" };
		expect(nextDay("2027-01-31", rule)).toBe("2027-02-28");
		expect(nextDay("2027-02-28", rule)).toBe("2027-03-31");
		expect(nextDay("2027-03-31", rule)).toBe("2027-04-30");
		expect(nextDay("2028-01-31", rule)).toBe("2028-02-29");
		expect(nextDay("2027-01-31", rule, "2027-07-10")).toBe("2027-07-31");
		// the date was moved to another day since: the rule follows it
		expect(nextDay("2027-03-05", rule)).toBe("2027-04-05");
		// without a day, the one of the due date
		expect(nextDay("2027-01-15", { every: "month", from: "due" })).toBe(
			"2027-02-15",
		);
	});

	it("remembers the day of the month in the rule it hands on", () => {
		const first = next(
			day("2027-01-31"),
			{ every: "month", from: "due" },
			"2027-01-31",
		);
		expect(first?.value.repeat).toMatchObject({ day: 31 });
		const second = next(day("2027-02-28"), first?.value.repeat, "2027-02-28");
		expect(second?.due.start).toBe("2027-03-31");
	});

	it("comes back to 29 February", () => {
		const rule = { every: "year", day: 29, from: "due" };
		expect(nextDay("2028-02-29", rule)).toBe("2029-02-28");
		expect(nextDay("2029-02-28", rule)).toBe("2030-02-28");
		expect(nextDay("2031-02-28", rule)).toBe("2032-02-29");
		expect(nextDay("2028-02-29", { every: "year", from: "due" })).toBe(
			"2029-02-28",
		);
		expect(
			nextDay("2027-05-04", { every: "year", from: "due" }, "2030-01-01"),
		).toBe("2030-05-04");
	});

	it("counts from the day it was done when asked", () => {
		expect(
			nextDay("2027-03-01", { every: "day", from: "done" }, "2027-03-10"),
		).toBe("2027-03-11");
		expect(
			nextDay("2027-03-01", { every: "week", from: "done" }, "2027-03-10"),
		).toBe("2027-03-17");
		expect(
			nextDay(
				"2027-03-01",
				{ every: "week", days: [1], from: "done" },
				"2027-03-10",
			),
		).toBe("2027-03-15");
		expect(
			nextDay(
				"2027-01-05",
				{ every: "month", day: 5, from: "done" },
				"2027-01-31",
			),
		).toBe("2027-02-28");
		expect(
			nextDay("2027-01-05", { every: "year", from: "done" }, "2028-02-29"),
		).toBe("2029-02-28");
	});

	it("stops after until", () => {
		const rule = { every: "week", from: "due", until: "2027-03-17" };
		expect(nextDay("2027-03-10", rule)).toBe("2027-03-17");
		expect(nextDay("2027-03-17", rule)).toBeNull();
	});

	it("is null for a rule it does not know", () => {
		expect(
			next(day("2027-03-10"), { every: "workday", from: "due" }, "2027-03-10"),
		).toBeNull();
		expect(next(day("2027-03-10"), undefined, "2027-03-10")).toBeNull();
	});

	it("keeps the time of day over both clock changes, and the length", () => {
		const daily = { every: "day", from: "due" };
		const spring = next(timed("2027-03-27", "18:00"), daily, "2027-03-27");
		expect(spring && isoInZone(spring.due.start as number, zone)).toBe(
			"2027-03-28T18:00:00.000+02:00",
		);
		const autumn = next(timed("2027-10-30", "18:00"), daily, "2027-10-30");
		expect(autumn && isoInZone(autumn.due.start as number, zone)).toBe(
			"2027-10-31T18:00:00.000+01:00",
		);
		const long = next(
			{
				time: true,
				start: at("2027-03-10", "09:00"),
				end: at("2027-03-12", "17:00"),
			},
			{ every: "week", from: "due" },
			"2027-03-10",
		);
		expect(long?.due).toEqual({
			time: true,
			start: at("2027-03-17", "09:00"),
			end: at("2027-03-19", "17:00"),
		});
		expect(
			next(day("2027-03-10", "2027-03-12"), daily, "2027-03-12")?.due,
		).toEqual(day("2027-03-11", "2027-03-13"));
	});

	it("keeps the wanted time over a night that does not have it", () => {
		const daily = { every: "day" as const, from: "due" as const };
		const before = next(timed("2027-03-27", "02:30"), daily, "2027-03-27");
		// that night the clock goes from 02:00 to 03:00
		expect(before?.due).toEqual(timed("2027-03-28", "03:30"));
		const after = next(
			before?.due as never,
			before?.value.repeat as never,
			"2027-03-28",
		);
		expect(after?.due).toEqual(timed("2027-03-29", "02:30"));
		expect(after?.value.repeat).toEqual(daily);
		// a time moved by hand since counts instead
		const moved = next(
			timed("2027-03-28", "07:00"),
			before?.value.repeat as never,
			"2027-03-28",
		);
		expect(moved?.due).toEqual(timed("2027-03-29", "07:00"));
	});

	it("moves a chosen time of the reminder by the same days", () => {
		const found = next(
			timed("2027-03-27", "18:00"),
			{ every: "week", from: "due" },
			"2027-03-27",
			{ at: at("2027-03-26", "08:30") },
		);
		expect(found?.value.remind).toEqual({ at: at("2027-04-02", "08:30") });
		expect(
			next(day("2027-03-10"), { every: "day", from: "due" }, "2027-03-10", {
				before: 10,
			})?.value.remind,
		).toEqual({ before: 10 });
	});
});

describe("when to remind", () => {
	it("counts a date without a time as the set time", () => {
		expect(DB_DAY_TIME).toBe("09:00");
		expect(dueInstant(day("2027-03-10"), "09:00", zone)).toBe(
			at("2027-03-10", "09:00"),
		);
		expect(dueInstant(day("2027-03-10", "2027-03-12"), "07:30", zone)).toBe(
			at("2027-03-12", "07:30"),
		);
		expect(remindAt(day("2027-03-10"), { before: 60 }, "09:00", zone)).toBe(
			at("2027-03-10", "08:00"),
		);
	});

	it("takes one day before as the same time on the day before, over a clock change", () => {
		for (const [due, before] of [
			["2027-03-28", "2027-03-27"],
			["2027-10-31", "2027-10-30"],
		] as const) {
			expect(
				remindAt(timed(due, "10:00"), { before: "day" }, "09:00", zone),
			).toBe(at(before, "10:00"));
			expect(remindAt(day(due), { before: "day" }, "09:00", zone)).toBe(
				at(before, "09:00"),
			);
		}
		// a time that does not exist that night counts as that much later
		expect(dueInstant(day("2027-03-28"), "02:30", zone)).toBe(
			at("2027-03-28", "03:30"),
		);
	});

	it("has a key that changes with the due date and the reminder, not with the set time", () => {
		const key = remindKey("d".repeat(12), "e".repeat(12), day("2027-03-10"), {
			before: 0,
		});
		expect(
			remindKey("d".repeat(12), "e".repeat(12), day("2027-03-10"), {
				before: 0,
			}),
		).toBe(key);
		expect(
			remindKey("d".repeat(12), "e".repeat(12), day("2027-03-11"), {
				before: 0,
			}),
		).not.toBe(key);
		expect(
			remindKey("d".repeat(12), "e".repeat(12), day("2027-03-10"), {
				before: 10,
			}),
		).not.toBe(key);
	});

	it("says it in words", () => {
		const say = (
			due: Parameters<typeof reminderText>[0]["due"],
			now: number,
			repeat?: unknown,
		) =>
			reminderText({
				due,
				now,
				list: "To-dos",
				dayTime: "09:00",
				timeZone: zone,
				value: repeat ? { repeat } : {},
			});
		const six = timed("2027-03-10", "18:00");
		expect(say(six, at("2027-03-10", "18:00"))).toBe("Due now · To-dos");
		expect(say(six, at("2027-03-10", "17:50"))).toBe(
			"Due in 10 minutes, at 18:00 · To-dos",
		);
		expect(say(six, at("2027-03-10", "17:00"))).toBe(
			"Due in 1 hour, at 18:00 · To-dos",
		);
		expect(say(six, at("2027-03-10", "07:00"))).toBe(
			"Due today at 18:00 · To-dos",
		);
		expect(say(six, at("2027-03-09", "18:00"))).toBe(
			"Due tomorrow at 18:00 · To-dos",
		);
		expect(say(six, at("2027-03-05", "18:00"))).toBe(
			"Due Wed 10 Mar at 18:00 · To-dos",
		);
		expect(say(six, at("2027-03-10", "20:00"))).toBe(
			"Was due at 18:00 · To-dos",
		);
		expect(say(six, at("2027-03-11", "07:00"))).toBe(
			"Was due yesterday at 18:00 · To-dos",
		);
		expect(say(six, at("2027-03-14", "07:00"))).toBe(
			"Was due Wed 10 Mar at 18:00 · To-dos",
		);
		expect(say(day("2027-03-10"), at("2027-03-10", "09:00"))).toBe(
			"Due today · To-dos",
		);
		expect(say(day("2027-03-10"), at("2027-03-09", "09:00"))).toBe(
			"Due tomorrow · To-dos",
		);
		expect(say(day("2027-03-10"), at("2027-03-11", "09:00"))).toBe(
			"Was due yesterday · To-dos",
		);
		expect(
			say(six, at("2027-03-10", "18:00"), {
				every: "week",
				days: [7, 4],
				from: "due",
			}),
		).toBe("Due now · To-dos · repeats Thu and Sun");
	});

	it("says a rule in words", () => {
		expect(repeatWords({ every: "day", from: "due" })).toBe("daily");
		expect(repeatWords({ every: "week", from: "due" })).toBe("weekly");
		expect(repeatWords({ every: "week", days: [1, 3, 5], from: "due" })).toBe(
			"Mon, Wed and Fri",
		);
		expect(repeatWords({ every: "month", from: "due" })).toBe("monthly");
		expect(repeatWords({ every: "year", from: "due" })).toBe("yearly");
		expect(repeatWords({ every: "workday" } as never)).toBe("");
	});
});

const cid = "reminder0001";
const column: DbColumn = { id: cid, name: "Reminder", type: "reminder" };
const full = {
	remind: { before: 10 },
	repeat: { every: "week", days: [1], from: "due", until: "2027-12-31" },
};

describe("a reminder cell", () => {
	it("takes a reminder, a repeat or both, and keeps what it does not know", () => {
		expect(checkValue(column, full)).toEqual({ ok: true, value: full });
		expect(checkValue(column, { remind: { at: 5 } })).toMatchObject({
			ok: true,
		});
		const later = { remind: { before: 0, sound: "bell" }, extra: 1 };
		expect(checkValue(column, later)).toEqual({ ok: true, value: later });
		expect(checkValue(column, {})).toEqual({ ok: true, value: undefined });
		expect(checkValue(column, null)).toEqual({ ok: true, value: undefined });
	});

	it("refuses what is none", () => {
		for (const value of [
			"tomorrow",
			{ remind: { before: 5 } },
			{ remind: {} },
			{ repeat: { every: "hour", from: "due" } },
			{ repeat: { every: "week", days: [0], from: "due" } },
			{ repeat: { every: "month", day: 32, from: "due" } },
			{ repeat: { every: "day", from: "due", until: "soon" } },
			{ repeat: { every: "day" } },
		])
			expect(checkValue(column, value).ok, JSON.stringify(value)).toBe(false);
	});

	it("has words, for the search, the sort and a change of type", () => {
		expect(valueText(column, full)).toBe("10 minutes before, repeats Mon");
		expect(valueText(column, { remind: { before: 0 } })).toBe(
			"At the due time",
		);
		expect(valueText(column, { remind: { before: "day" } })).toBe(
			"1 day before",
		);
		expect(valueText(column, "x")).toBe("");
		expect(
			convertValue(
				column,
				{ id: "text00000001", name: "T", type: "text" },
				full,
			),
		).toEqual({ value: "10 minutes before, repeats Mon", lost: true });
		expect(
			convertValue(
				{ id: "text00000001", name: "T", type: "text" },
				column,
				"soon",
			),
		).toEqual({ value: undefined, lost: true });
	});

	it("can be filtered by having a reminder or a repeat", () => {
		const schema: DbSchema = {
			titleName: "Name",
			columns: [column],
			views: [],
			roles: { reminder: { column: cid } },
		};
		const entry = (id: string, value?: unknown): DbEntry => ({
			id: id.padEnd(12, "0"),
			title: id,
			values: value ? { [cid]: value as never } : {},
			sort: id,
			createdAt: 0,
			deletedAt: null,
			pageId: null,
		});
		const entries = [
			entry("a", { remind: { before: 0 } }),
			entry("b", { repeat: { every: "day", from: "due" } }),
			entry("c"),
		];
		const found = (op: string, value?: unknown) =>
			queryEntries(
				schema,
				entries,
				{
					filter: { match: "all", conditions: [{ column: cid, op, value }] },
				},
				{ timeZone: zone, now: 0 },
			).map((e) => e.title);
		expect(found("is", "reminder")).toEqual(["a"]);
		expect(found("isNot", "reminder")).toEqual(["b", "c"]);
		expect(found("is", "repeat")).toEqual(["b"]);
		expect(found("notEmpty")).toEqual(["a", "b"]);
		expect(dbReminderColumn(schema)?.id).toBe(cid);
		expect(
			dbReminderColumn({ ...schema, columns: [{ ...column, type: "text" }] }),
		).toBeNull();
		const set = applyAll(dbState(schema, entries), [
			{
				op: "entry.set",
				entry: entries[2]?.id as string,
				column: cid,
				value: full,
			},
		]);
		expect(set.ok).toBe(true);
	});
});

describe("what a cell says of a chosen time", () => {
	it("says it as the other places do", () => {
		expect(
			reminderValueText({ remind: { at: at("2027-01-07", "08:30") } }, zone),
		).toBe("Reminder Thu 7 Jan, 08:30");
	});

	it("takes the day and the time in the form of whoever shows it", () => {
		expect(
			reminderValueText({ remind: { at: at("2027-01-07", "08:30") } }, zone, {
				day: (d) => `<${d}>`,
				time: (t) => `[${t}]`,
			}),
		).toBe("Reminder <2027-01-07>, [08:30]");
	});
});

describe("stored values that are nonsense", () => {
	it("are no date, so that filters, sorts and calendars go on without them", () => {
		for (const value of [
			day("2027-99-99"),
			day("2027-01-01", "2027-00-10"),
			{ time: true, start: 1e300 },
			{ time: true, start: 0, end: -1e18 },
		])
			expect(asDate(value)).toBeNull();
		expect(asDate(day("2027-02-28"))).not.toBeNull();
		expect(asDate({ time: true, start: -1 })).not.toBeNull();
	});

	it("are no rule and no reminder", () => {
		for (const repeat of [
			{ every: "week", days: [9], from: "due" },
			{ every: "week", days: 3, from: "due" },
			{ every: "month", day: "x", from: "due" },
			{ every: "day", time: 5, from: "due" },
		])
			expect(asReminder({ repeat })?.repeat).toBeUndefined();
		expect(asReminder({ remind: { at: 1e300 } })?.remind).toBeUndefined();
		expect(
			asReminder({ remind: { at: 1, time: "99:99" } })?.remind,
		).toBeUndefined();
	});
});

describe("a chosen reminder time on a repeat", () => {
	it("keeps the wanted time over a night that does not have it", () => {
		const daily = { every: "day", from: "due" };
		const before = next(day("2027-03-27"), daily, "2027-03-27", {
			at: at("2027-03-27", "02:30"),
		});
		expect(before?.value.remind).toEqual({
			at: at("2027-03-28", "03:30"),
			time: "02:30",
		});
		const after = next(
			before?.due as never,
			before?.value.repeat,
			"2027-03-28",
			before?.value.remind,
		);
		expect(after?.value.remind).toEqual({ at: at("2027-03-29", "02:30") });
		// a time chosen by hand since counts instead
		const moved = next(
			before?.due as never,
			before?.value.repeat,
			"2027-03-28",
			{ at: at("2027-03-28", "07:00"), time: "02:30" },
		);
		expect(moved?.value.remind).toEqual({ at: at("2027-03-29", "07:00") });
	});
});
