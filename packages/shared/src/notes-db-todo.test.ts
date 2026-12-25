import { describe, expect, test } from "vitest";
import {
	addDays,
	dbDone,
	dbDueColumn,
	entriesInRange,
	groupDue,
	isPageContent,
} from "./notes-db-todo.js";
import type { DbDateValue, DbEntry, DbSchema } from "./notes-db-types.js";
import { dayOfInstant } from "./notes-db-zone.js";

const DONE = "done00000000";
const DUE = "due000000000";
const STATE = "state0000000";
const FINISHED = "finished0000";
const OPEN = "open00000000";

const schema: DbSchema = {
	titleName: "Name",
	columns: [
		{ id: DONE, name: "Done", type: "checkbox" },
		{ id: DUE, name: "Due", type: "date" },
		{
			id: STATE,
			name: "State",
			type: "choice",
			options: [
				{ id: OPEN, name: "Open", colour: "gray" },
				{ id: FINISHED, name: "Finished", colour: "green" },
			],
		},
	],
	views: [],
	roles: { done: { column: DONE }, due: { column: DUE } },
};

let n = 0;
function entry(
	title: string,
	due?: DbDateValue,
	values: DbEntry["values"] = {},
): DbEntry {
	n += 1;
	return {
		id: `e${String(n).padStart(11, "0")}`,
		title,
		values: { ...(due ? { [DUE]: due } : {}), ...values },
		sort: `m${String(n).padStart(6, "0")}1`,
		createdAt: 0,
		deletedAt: null,
		pageId: null,
	};
}

const day = (start: string, end?: string): DbDateValue => ({
	time: false,
	start,
	...(end ? { end } : {}),
});
const at = (start: string, end?: string): DbDateValue => ({
	time: true,
	start: Date.parse(start),
	...(end ? { end: Date.parse(end) } : {}),
});

const titles = (groups: ReturnType<typeof groupDue>) =>
	Object.fromEntries(groups.map((g) => [g.key, g.entries.map((e) => e.title)]));

/** Noon of 2026-03-10 in Berlin. */
const ctx = {
	timeZone: "Europe/Berlin",
	today: "2026-03-10",
	now: Date.parse("2026-03-10T11:00:00Z"),
};

describe("days", () => {
	test("an instant just before and just after midnight is on two days", () => {
		expect(
			dayOfInstant(Date.parse("2026-03-10T22:59:59.999Z"), "Europe/Berlin"),
		).toBe("2026-03-10");
		expect(
			dayOfInstant(Date.parse("2026-03-10T23:00:00Z"), "Europe/Berlin"),
		).toBe("2026-03-11");
	});

	test("summer time moves midnight by an hour", () => {
		// Berlin springs forward on 2026-03-29: midnight after it is at 22:00 UTC.
		expect(
			dayOfInstant(Date.parse("2026-03-29T22:00:00Z"), "Europe/Berlin"),
		).toBe("2026-03-30");
		expect(
			dayOfInstant(Date.parse("2026-03-28T22:00:00Z"), "Europe/Berlin"),
		).toBe("2026-03-28");
		// And back on 2026-10-25.
		expect(
			dayOfInstant(Date.parse("2026-10-25T22:59:00Z"), "Europe/Berlin"),
		).toBe("2026-10-25");
	});

	test("days are counted across months, years and summer time", () => {
		expect(addDays("2026-03-28", 7)).toBe("2026-04-04");
		expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
		expect(addDays("2028-03-01", -1)).toBe("2028-02-29");
	});
});

describe("to-do groups", () => {
	test("all six, in order, also empty ones", () => {
		expect(groupDue(schema, [], ctx).map((g) => g.key)).toEqual([
			"overdue",
			"today",
			"week",
			"later",
			"none",
			"done",
		]);
	});

	test("by the day; next 7 days end with the seventh", () => {
		const groups = groupDue(
			schema,
			[
				entry("later", day("2026-03-18")),
				entry("seventh", day("2026-03-17")),
				entry("tomorrow", day("2026-03-11")),
				entry("today", day("2026-03-10")),
				entry("yesterday", day("2026-03-09")),
				entry("none"),
				entry("done", day("2026-03-01"), { [DONE]: true }),
			],
			ctx,
		);
		expect(titles(groups)).toEqual({
			overdue: ["yesterday"],
			today: ["today"],
			week: ["tomorrow", "seventh"],
			later: ["later"],
			none: ["none"],
			done: ["done"],
		});
	});

	test("a date with an end is due at its end", () => {
		const groups = groupDue(
			schema,
			[
				entry("runs", day("2026-03-01", "2026-03-10")),
				entry("starts today", day("2026-03-10", "2026-03-30")),
				entry("over", day("2026-03-01", "2026-03-09")),
			],
			ctx,
		);
		expect(titles(groups)).toMatchObject({
			overdue: ["over"],
			today: ["runs"],
			later: ["starts today"],
		});
	});

	test("a time is over when it has passed, a day when the day has", () => {
		const groups = groupDue(
			schema,
			[
				entry("18:00", at("2026-03-10T17:00:00Z")),
				entry("09:00", at("2026-03-10T08:00:00Z")),
				entry("all day", day("2026-03-10")),
				entry("still on", at("2026-03-10T08:00:00Z", "2026-03-10T17:30:00Z")),
				entry("23:59 yesterday", at("2026-03-09T22:59:00Z")),
				entry("00:00", at("2026-03-10T23:00:00Z")),
			],
			ctx,
		);
		expect(titles(groups)).toMatchObject({
			overdue: ["23:59 yesterday", "09:00"],
			// A whole day before the times of that day, then by the end.
			today: ["all day", "18:00", "still on"].sort((a, b) =>
				a === "all day" ? -1 : b === "all day" ? 1 : 0,
			),
			week: ["00:00"],
		});
		expect(titles(groups).today).toEqual(["all day", "18:00", "still on"]);
	});

	test("the same due time keeps the own order; undated done ones come last", () => {
		const a = entry("a", day("2026-03-10"));
		const b = entry("b", day("2026-03-10"));
		const groups = groupDue(
			schema,
			[
				b,
				a,
				entry("undated", undefined, { [DONE]: true }),
				entry("dated", day("2030-01-01"), { [DONE]: true }),
			],
			ctx,
		);
		expect(titles(groups)).toMatchObject({
			today: ["a", "b"],
			done: ["dated", "undated"],
		});
	});

	test("dates far away", () => {
		const groups = groupDue(
			schema,
			[
				entry("last", day("9999-12-31")),
				entry("first", day("0001-01-01")),
				entry("late time", at("9999-12-31T12:00:00Z")),
				entry("early time", at("0001-01-01T12:00:00Z")),
			],
			ctx,
		);
		expect(titles(groups)).toMatchObject({
			overdue: ["first", "early time"],
			later: ["last", "late time"],
		});
	});

	test("done as a choice; deleted entries are left out", () => {
		const groups = groupDue(
			{
				...schema,
				roles: {
					done: { column: STATE, option: FINISHED },
					due: { column: DUE },
				},
			},
			[
				entry("x", undefined, { [STATE]: FINISHED }),
				entry("y", undefined, { [STATE]: OPEN }),
				{ ...entry("gone"), deletedAt: 1 },
			],
			ctx,
		);
		expect(titles(groups)).toMatchObject({ done: ["x"], none: ["y"] });
	});

	test("a list that lost its roles shows everything as open and undated", () => {
		const groups = groupDue(
			{ ...schema, roles: {} },
			[entry("x", day("2026-03-01"), { [DONE]: true })],
			ctx,
		);
		expect(titles(groups)).toMatchObject({ none: ["x"], done: [] });
	});
});

describe("what done and due are", () => {
	const roles = (done?: { column: string; option?: string }) => ({
		...schema,
		roles: done ? { done } : {},
	});

	test("a tick column or one choice of a choice column", () => {
		expect(dbDone(roles({ column: DONE }))).toMatchObject({
			ok: true,
			column: { id: DONE },
		});
		expect(dbDone(roles({ column: STATE, option: FINISHED }))).toMatchObject({
			ok: true,
			option: FINISHED,
		});
	});

	test("says what is missing", () => {
		const message = (s: DbSchema) => {
			const found = dbDone(s);
			return found.ok ? "" : found.message;
		};
		expect(message(roles())).toMatch(/no “done” yet/);
		expect(message(roles({ column: "nope00000000" }))).toMatch(/was deleted/);
		expect(message(roles({ column: DUE }))).toMatch(/changed/);
		expect(message(roles({ column: STATE }))).toMatch(/changed/);
		expect(message(roles({ column: DONE, option: FINISHED }))).toMatch(
			/changed/,
		);
		expect(message(roles({ column: STATE, option: "nope00000000" }))).toMatch(
			/choice .* was deleted/,
		);
	});

	test("due is a date column", () => {
		expect(dbDueColumn(schema)?.id).toBe(DUE);
		expect(
			dbDueColumn({ ...schema, roles: { due: { column: DONE } } }),
		).toBeNull();
		expect(dbDueColumn({ ...schema, roles: {} })).toBeNull();
	});
});

describe("calendar range", () => {
	const all = [
		entry("before", day("2026-02-27")),
		entry("into", day("2026-02-27", "2026-03-01")),
		entry("time", at("2026-03-05T12:00:00Z")),
		entry("day", day("2026-03-05")),
		entry("over all", day("2026-01-01", "2027-01-01")),
		entry("just before", at("2026-02-28T22:59:00Z")),
		entry("just after", at("2026-02-28T23:00:00Z")),
		entry("end of month", at("2026-03-31T21:59:00Z")),
		entry("next month", at("2026-03-31T22:00:00Z")),
		entry("undated"),
		{ ...entry("deleted", day("2026-03-05")), deletedAt: 1 },
	];

	test("what touches the days, by date, in the zone given; the rest without a date is counted", () => {
		const found = entriesInRange(all, DUE, {
			from: "2026-03-01",
			to: "2026-03-31",
			timeZone: "Europe/Berlin",
		});
		expect(found.entries.map((e) => e.title)).toEqual([
			"over all",
			"into",
			"just after",
			"day",
			"time",
			"end of month",
		]);
		expect(found.undated).toBe(1);
	});

	test("one day, far away", () => {
		const found = entriesInRange([entry("x", day("9999-12-31"))], DUE, {
			from: "9999-12-31",
			to: "9999-12-31",
			timeZone: "UTC",
		});
		expect(found.entries.map((e) => e.title)).toEqual(["x"]);
	});
});

describe("blocks for a page", () => {
	const p = (...children: unknown[]) => ({ type: "p", children });

	test("elements with children down to texts", () => {
		expect(isPageContent([p({ text: "a", bold: true })])).toBe(true);
		expect(
			isPageContent([p({ type: "a", url: "x", children: [{ text: "" }] })]),
		).toBe(true);
	});

	test("nothing else", () => {
		let deep: unknown = { text: "" };
		for (let i = 0; i < 80; i++) deep = p(deep);
		for (const bad of [
			[],
			[{ text: "a" }],
			[p()],
			[p("a")],
			[p({ text: 1 })],
			[{ type: "p" }],
			[deep],
			[JSON.parse('{"type":"p","__proto__":{},"children":[{"text":""}]}')],
		])
			expect(isPageContent(bad)).toBe(false);
	});
});
