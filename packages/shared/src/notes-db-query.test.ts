import { describe, expect, it } from "vitest";
import {
	compareText,
	type DbContext,
	groupEntries,
	queryEntries,
	statusSource,
	sumColumn,
} from "./notes-db-query.js";
import type {
	DbCondition,
	DbEntry,
	DbSchema,
	JsonValue,
} from "./notes-db-types.js";

const TEXT = "c00000000001";
const NUM = "c00000000002";
const BOX = "c00000000003";
const DATE = "c00000000004";
const CHOICE = "c00000000005";
const CHOICES = "c00000000006";
const PAGE = "c00000000007";
const MACHINE = "c00000000008";
const STACK = "c00000000009";
const STATUS = "c00000000010";
const LATER = "c00000000011";
const A = "o00000000001";
const B = "o00000000002";

const options = [
	{ id: A, name: "Zulu", colour: "red" as const },
	{ id: B, name: "Alpha", colour: "blue" as const },
];
const schema: DbSchema = {
	titleName: "Name",
	columns: [
		{ id: TEXT, name: "Text", type: "text" },
		{ id: NUM, name: "Cost", type: "number" },
		{ id: BOX, name: "Paid", type: "checkbox" },
		{ id: DATE, name: "Due", type: "date" },
		{ id: CHOICE, name: "Status", type: "choice", options },
		{ id: CHOICES, name: "Area", type: "choices", options },
		{ id: PAGE, name: "Page", type: "page" },
		{ id: MACHINE, name: "Machine", type: "thing" },
		{ id: STACK, name: "Stack", type: "thing" },
		{ id: STATUS, name: "State", type: "status", from: [STACK, MACHINE] },
		{ id: LATER, name: "Rating", type: "rating" },
	],
	views: [],
	roles: {},
};

let n = 0;
const entry = (
	title: string,
	values: Record<string, JsonValue> = {},
): DbEntry => ({
	id: `e${String(++n).padStart(11, "0")}`,
	title,
	values,
	sort: `a${String(n).padStart(6, "0")}z`,
	createdAt: 0,
	deletedAt: null,
	pageId: null,
});

/** Noon in Berlin on Thursday 24 December 2026. */
const ctx: DbContext = {
	timeZone: "Europe/Berlin",
	now: Date.UTC(2026, 11, 24, 11),
};
const titles = (list: DbEntry[]) => list.map((e) => e.title);
const day = (start: string, end?: string): JsonValue =>
	end ? { time: false, start, end } : { time: false, start };
const instant = (iso: string): JsonValue => ({
	time: true,
	start: Date.parse(iso),
});

const where = (
	list: DbEntry[],
	condition: DbCondition,
	context: DbContext = ctx,
) =>
	titles(
		queryEntries(
			schema,
			list,
			{ filter: { match: "all", conditions: [condition] } },
			context,
		),
	);

describe("compareText", () => {
	it("ignores case and accents and counts numbers as numbers", () => {
		const sorted = [
			"b10",
			"Äpfel",
			"b9",
			"apfel",
			"Zebra",
			"apple",
			"b09a",
		].sort(compareText);
		expect(sorted).toEqual([
			"apfel",
			"Äpfel",
			"apple",
			"b9",
			"b09a",
			"b10",
			"Zebra",
		]);
	});
});

describe("searching a part", () => {
	const list = [
		entry("Order 117"),
		entry("Plan 2024", { [TEXT]: "Größe 007" }),
		entry("Other"),
	];
	const found = (search: string) =>
		titles(queryEntries(schema, list, { search }, ctx));

	it("finds any part of a word or of a number", () => {
		expect(found("17")).toEqual(["Order 117"]);
		expect(found("20")).toEqual(["Plan 2024"]);
		expect(found("07")).toEqual(["Plan 2024"]);
		expect(found("rosse")).toEqual(["Plan 2024"]);
	});

	it("does the same in a condition; is means the whole text", () => {
		const text = (op: string, value: string) =>
			where(list, { column: TEXT, op, value });
		expect(text("contains", "07")).toEqual(["Plan 2024"]);
		expect(text("is", "grosse 007")).toEqual(["Plan 2024"]);
		expect(text("is", "grosse 7")).toEqual([]);
	});
});

describe("sort", () => {
	const by = (list: DbEntry[], column: string, dir: "asc" | "desc" = "asc") =>
		titles(queryEntries(schema, list, { sorts: [{ column, dir }] }, ctx));

	it("puts empty values last in both directions", () => {
		const list = [
			entry("none"),
			entry("two", { [NUM]: 2 }),
			entry("minus", { [NUM]: -1 }),
		];
		expect(by(list, NUM)).toEqual(["minus", "two", "none"]);
		expect(by(list, NUM, "desc")).toEqual(["two", "minus", "none"]);
	});

	it("sorts choices in the order of the column, not by name", () => {
		const list = [
			entry("b", { [CHOICE]: B }),
			entry("gone", { [CHOICE]: "o00000000009" }),
			entry("a", { [CHOICE]: A }),
		];
		expect(by(list, CHOICE)).toEqual(["a", "b", "gone"]);
	});

	it("keeps the own order between equal values and without any sort", () => {
		const list = [entry("first", { [NUM]: 1 }), entry("second", { [NUM]: 1 })];
		expect(by(list, NUM, "desc")).toEqual(["first", "second"]);
		expect(titles(queryEntries(schema, [...list].reverse(), {}, ctx))).toEqual([
			"first",
			"second",
		]);
	});

	it("puts a whole day before the times of that day, as the time zone sees it", () => {
		const list = [
			entry("noon", { [DATE]: instant("2026-12-24T11:00:00Z") }),
			entry("late", { [DATE]: instant("2026-12-23T23:30:00Z") }),
			entry("day", { [DATE]: day("2026-12-24") }),
			entry("before", { [DATE]: day("2026-12-23") }),
		];
		expect(by(list, DATE)).toEqual(["before", "day", "late", "noon"]);
		expect(
			titles(
				queryEntries(
					schema,
					list,
					{ sorts: [{ column: DATE, dir: "asc" }] },
					{ ...ctx, timeZone: "UTC" },
				),
			),
		).toEqual(["before", "late", "day", "noon"]);
	});

	it("uses several sorts and skips one on a column that is gone", () => {
		const list = [
			entry("y", { [NUM]: 1 }),
			entry("x", { [NUM]: 1 }),
			entry("w", { [NUM]: 2 }),
		];
		const sorted = queryEntries(
			schema,
			list,
			{
				sorts: [
					{ column: "c00000000099", dir: "asc" },
					{ column: NUM, dir: "asc" },
					{ column: "title", dir: "asc" },
				],
			},
			ctx,
		);
		expect(titles(sorted)).toEqual(["x", "y", "w"]);
	});
});

describe("filter", () => {
	const dates = [
		entry("yesterday", { [DATE]: day("2026-12-23") }),
		entry("today", { [DATE]: day("2026-12-24") }),
		entry("running", { [DATE]: day("2026-12-20", "2026-12-26") }),
		entry("in7", { [DATE]: day("2026-12-31") }),
		entry("in8", { [DATE]: day("2027-01-01") }),
		entry("earlier today", { [DATE]: instant("2026-12-24T07:00:00Z") }),
		entry("none"),
	];

	it.each<[string, unknown, string[]]>([
		["today", undefined, ["today", "running", "earlier today"]],
		["yesterday", undefined, ["yesterday", "running"]],
		["tomorrow", undefined, ["running"]],
		["next7", undefined, ["running", "in7"]],
		["last7", undefined, ["yesterday", "running"]],
		["overdue", undefined, ["yesterday", "earlier today"]],
		["before", "2026-12-24", ["yesterday", "running"]],
		["after", "2026-12-24", ["running", "in7", "in8"]],
		["on", "2026-12-21", ["running"]],
		["between", ["2026-12-30", "2027-01-05"], ["in7", "in8"]],
		["empty", undefined, ["none"]],
	])("date %s %s", (op, value, expected) => {
		expect(where(dates, { column: DATE, op, value })).toEqual(expected);
	});

	it("takes today from the time zone, also across the change to summer and winter time", () => {
		const list = [
			entry("spring", { [DATE]: instant("2026-03-28T23:30:00Z") }),
			entry("autumn", { [DATE]: instant("2026-10-25T22:30:00Z") }),
			entry("plain", { [DATE]: day("2026-03-29") }),
		];
		const on = (value: string, timeZone: string) =>
			where(list, { column: DATE, op: "on", value }, { ...ctx, timeZone });
		expect(on("2026-03-29", "Europe/Berlin")).toEqual(["spring", "plain"]);
		expect(on("2026-10-25", "Europe/Berlin")).toEqual(["autumn"]);
		expect(on("2026-03-28", "UTC")).toEqual(["spring"]);
		// A plain day is that day everywhere.
		for (const zone of [
			"Pacific/Kiritimati",
			"America/Los_Angeles",
			"Not/AZone",
		])
			expect(on("2026-03-29", zone)).toContain("plain");
	});

	const list = [
		entry("Roof tiles", {
			[TEXT]: "Ask Kim",
			[NUM]: 400,
			[BOX]: true,
			[CHOICE]: A,
			[CHOICES]: [A, B],
		}),
		entry("Raised bed", {
			[NUM]: 90,
			[CHOICE]: B,
			[MACHINE]: { kind: "machine", id: "build-vm", name: "build-vm" },
			[LATER]: 3,
		}),
		entry("Paint"),
	];

	it.each<[DbCondition, string[]]>([
		[{ column: "title", op: "contains", value: "RA" }, ["Raised bed"]],
		[{ column: TEXT, op: "is", value: "ask kim" }, ["Roof tiles"]],
		[
			{ column: TEXT, op: "notContains", value: "kim" },
			["Raised bed", "Paint"],
		],
		[{ column: NUM, op: "gt", value: 90 }, ["Roof tiles"]],
		[{ column: NUM, op: "lte", value: 90 }, ["Raised bed"]],
		[{ column: NUM, op: "isNot", value: 90 }, ["Roof tiles", "Paint"]],
		[{ column: BOX, op: "is", value: false }, ["Raised bed", "Paint"]],
		[{ column: CHOICE, op: "is", value: [A, B] }, ["Roof tiles", "Raised bed"]],
		[{ column: CHOICE, op: "isNot", value: A }, ["Raised bed", "Paint"]],
		[{ column: CHOICES, op: "contains", value: B }, ["Roof tiles"]],
		[{ column: CHOICES, op: "empty" }, ["Raised bed", "Paint"]],
		[{ column: MACHINE, op: "is", value: "machine:build-vm" }, ["Raised bed"]],
		[{ column: LATER, op: "notEmpty" }, ["Raised bed"]],
	])("%o", (condition, expected) => {
		expect(where(list, condition)).toEqual(expected);
	});

	it.each<DbCondition>([
		{ column: "c00000000099", op: "is", value: 1 },
		{ column: NUM, op: "sounds-like", value: 1 },
		{ column: NUM, op: "gt" },
		{ column: NUM, op: "gt", value: "5" },
		{ column: DATE, op: "before", value: "soon" },
		{ column: LATER, op: "is", value: 3 },
		{ column: TEXT, op: "contains", value: "" },
	])("ignores a condition it cannot use: %o", (condition) => {
		expect(where(list, condition)).toHaveLength(3);
	});

	it("can match any, adds the filter of the place, searches, and never shows deleted ones", () => {
		const gone = { ...entry("Old"), deletedAt: 5 };
		const found = queryEntries(
			schema,
			[...list, gone],
			{
				filter: {
					match: "any",
					conditions: [
						{ column: NUM, op: "gt", value: 100 },
						{ column: "title", op: "is", value: "paint" },
					],
				},
				extra: {
					match: "all",
					conditions: [{ column: BOX, op: "is", value: false }],
				},
			},
			ctx,
		);
		expect(titles(found)).toEqual(["Paint"]);
		expect(
			titles(
				queryEntries(schema, [...list, gone], { search: "kim roof" }, ctx),
			),
		).toEqual(["Roof tiles"]);
		expect(
			titles(queryEntries(schema, [...list, gone], { search: "old" }, ctx)),
		).toEqual([]);
		expect(titles(queryEntries(schema, list, { search: "zulu" }, ctx))).toEqual(
			["Roof tiles"],
		);
	});
});

describe("group", () => {
	const keys = (list: DbEntry[], column: string) =>
		groupEntries(schema, list, column, ctx).map((g) => [
			g.key,
			titles(g.entries),
		]);

	it("gives every choice a group, in the order of the column, empty last", () => {
		const list = [
			entry("none"),
			entry("b", { [CHOICE]: B }),
			entry("gone", { [CHOICE]: "o00000000009" }),
		];
		expect(keys(list, CHOICE)).toEqual([
			[A, []],
			[B, ["b"]],
			[null, ["none", "gone"]],
		]);
	});

	it("puts an entry with several choices in each", () => {
		expect(keys([entry("both", { [CHOICES]: [B, A] })], CHOICES)).toEqual([
			[A, ["both"]],
			[B, ["both"]],
		]);
	});

	it("groups dates as a to-do list shows them", () => {
		const list = [
			entry("late", { [DATE]: day("2026-12-01") }),
			entry("now", { [DATE]: day("2026-12-24") }),
			entry("soon", { [DATE]: day("2026-12-31") }),
			entry("far", { [DATE]: day("2027-03-01") }),
			entry("never"),
		];
		expect(keys(list, DATE).map(([k]) => k)).toEqual([
			"overdue",
			"today",
			"week",
			"later",
			null,
		]);
	});

	it("groups ticks and texts", () => {
		expect(keys([entry("x", { [BOX]: true }), entry("y")], BOX)).toEqual([
			["false", ["y"]],
			["true", ["x"]],
		]);
		expect(
			keys([entry("x", { [TEXT]: "b" }), entry("y", { [TEXT]: "A" })], TEXT),
		).toEqual([
			["A", ["y"]],
			["b", ["x"]],
		]);
		expect(groupEntries(schema, [entry("x")], "c00000000099", ctx)).toEqual([]);
	});
});

describe("sums and status", () => {
	const list = [
		entry("a", { [NUM]: 0.5, [BOX]: true }),
		entry("b", { [NUM]: 2 }),
		entry("c"),
	];

	it("adds up and counts", () => {
		expect(sumColumn(schema, list, "title", "count")).toBe(3);
		expect(sumColumn(schema, list, NUM, "sum")).toBe(2.5);
		expect(sumColumn(schema, list, NUM, "filled")).toBe(2);
		expect(sumColumn(schema, list, NUM, "empty")).toBe(1);
		expect(sumColumn(schema, list, BOX, "checked")).toBe(1);
		expect(sumColumn(schema, list, NUM, "median")).toBeNull();
		expect(sumColumn(schema, list, "c00000000099", "count")).toBeNull();
	});

	it("reads the status from the first filled thing column", () => {
		const column = schema.columns.find((c) => c.id === STATUS);
		if (!column) throw new Error("no column");
		const machine = { kind: "machine", id: "mail-vm", name: "mail-vm" };
		const stack = { kind: "stack", id: "media", name: "media" };
		expect(
			statusSource(column, entry("a", { [MACHINE]: machine, [STACK]: stack })),
		).toEqual(stack);
		expect(statusSource(column, entry("b", { [MACHINE]: machine }))).toEqual(
			machine,
		);
		expect(statusSource(column, entry("c"))).toBeNull();
	});

	it("filters and sorts by a status the caller knows", () => {
		const things = [entry("up"), entry("down")];
		const context: DbContext = {
			...ctx,
			statusText: (e) => (e.title === "up" ? "Running" : "Stopped"),
		};
		expect(
			where(things, { column: STATUS, op: "is", value: "running" }, context),
		).toEqual(["up"]);
		expect(
			titles(
				queryEntries(
					schema,
					things,
					{ sorts: [{ column: STATUS, dir: "desc" }] },
					context,
				),
			),
		).toEqual(["down", "up"]);
	});
});
