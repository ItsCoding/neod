import { type DbDueGroup, type DbSchema, parseDbSchema } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { formatDate, formatTime, formatWeekdayDate } from "@/lib/format";
import { fakeEntry } from "../fake-db-api";
import {
	type DueServer,
	dueView,
	dueWords,
	guessRoles,
	missingWords,
	moveToDay,
	NEW,
	roleCommands,
	sameDue,
} from "./todo-model";

const DONE = "doneaaaaaaaa";
const DUE = "dueaaaaaaaaa";
const schema: DbSchema = {
	titleName: "Name",
	columns: [
		{ id: DONE, name: "Done", type: "checkbox" },
		{ id: DUE, name: "Due", type: "date" },
	],
	views: [{ id: "viewaaaaaaaa", name: "To do", kind: "todo" }],
	roles: { done: { column: DONE }, due: { column: DUE } },
};
const day = (start: string) => ({ time: false as const, start });
const at = (instant: string) => ({
	time: true as const,
	start: Date.parse(instant),
});

const view = (
	rows: ReturnType<typeof fakeEntry>[],
	now: string,
	more: Partial<Parameters<typeof dueView>[0]> = {},
) =>
	dueView({
		schema,
		rows,
		server: null,
		fresh: new Set(),
		lingering: new Map(),
		doneOpen: false,
		now: Date.parse(now),
		timeZone: "Europe/Berlin",
		...more,
	});
const titles = (v: ReturnType<typeof view>, key: DbDueGroup) =>
	v.groups.find((g) => g.key === key)?.entries.map((e) => e.title);

describe("the groups", () => {
	const rows = [
		fakeEntry("fifteenth", { [DUE]: day("2027-01-15") }, "1"),
		fakeEntry("at nine", { [DUE]: at("2027-01-15T08:00:00Z") }, "2"),
	];

	it("turns over at midnight of the given zone, not of this device", () => {
		// 23:59 and 00:01 in Berlin.
		const before = view(rows, "2027-01-15T22:59:00Z");
		expect(before.day).toBe("2027-01-15");
		expect(titles(before, "today")).toEqual(["fifteenth"]);
		expect(titles(before, "overdue")).toEqual(["at nine"]);
		const after = view(rows, "2027-01-15T23:01:00Z");
		expect(after.day).toBe("2027-01-16");
		expect(titles(after, "today")).toEqual([]);
		expect(titles(after, "overdue")).toEqual(["fifteenth", "at nine"]);
	});

	it("goes by the server's clock and zone when this device's is wrong", () => {
		const server: DueServer = {
			membership: new Map(),
			groups: [],
			day: "2027-01-16",
			timeZone: "Pacific/Auckland",
			skew: 3_600_000,
		};
		const v = view(rows, "2027-01-15T10:30:00Z", { server });
		expect(v.day).toBe("2027-01-16");
		expect(v.timeZone).toBe("Pacific/Auckland");
	});

	it("moves the server's counts by what changed here since", () => {
		const one = fakeEntry("one", { [DUE]: day("2027-01-15") }, "1");
		const server: DueServer = {
			membership: new Map([[one.id, "today"]]),
			groups: [
				{ key: "today", label: "", count: 40, next: "x" },
				{ key: "done", label: "", count: 7 },
			],
			day: "2027-01-15",
			timeZone: "Europe/Berlin",
			skew: 0,
		};
		const now = "2027-01-15T10:00:00Z";
		const counts = (v: ReturnType<typeof view>) =>
			Object.fromEntries(v.groups.map((g) => [g.key, g.count]));
		const ticked = { ...one, values: { ...one.values, [DONE]: true } };
		expect(counts(view([ticked], now, { server }))).toMatchObject({
			today: 39,
			done: 8,
		});
		// Gone from the list: deleted.
		expect(counts(view([], now, { server }))).toMatchObject({
			today: 39,
			done: 7,
		});
		const added = fakeEntry("new", {}, "2");
		expect(
			counts(view([one, added], now, { server, fresh: new Set([added.id]) })),
		).toMatchObject({ today: 40, none: 1 });
		// Ticked a moment ago: still counted and shown where it was.
		const stays = view([ticked], now, {
			server,
			lingering: new Map([[one.id, "today"]]),
		});
		expect(titles(stays, "today")).toEqual(["one"]);
		expect(counts(stays)).toMatchObject({ today: 40, done: 7 });
	});

	it("says which entries are due at the very same time", () => {
		const list = [
			fakeEntry("a", { [DUE]: day("2027-01-15") }),
			fakeEntry("b", { [DUE]: day("2027-01-16") }),
			fakeEntry("c", { [DUE]: day("2027-01-16") }),
		];
		expect(sameDue(list, DUE, list[1]?.id as string, "UTC")).toEqual({
			from: 1,
			to: 2,
		});
	});
});

// As the rest of neod writes dates, in this device's language.
const weekday = (d: string) =>
	formatWeekdayDate(new Date(`${d}T12:00:00Z`), "UTC");
const time = (instant: string) =>
	formatTime(Date.parse(instant), "Europe/Berlin");

describe("the words of a date", () => {
	const now = Date.parse("2027-01-15T10:00:00Z");
	const words = (value: Parameters<typeof dueWords>[0]) =>
		dueWords(value, "2027-01-15", "Europe/Berlin", now);

	it("counts the days it is late, and marks today", () => {
		expect(words(day("2027-01-12"))).toEqual({
			text: weekday("2027-01-12"),
			late: "3 days late",
			tone: "late",
		});
		expect(words(day("2027-01-14")).late).toBe("1 day late");
		expect(words(day("2027-01-15"))).toEqual({ text: "Today", tone: "today" });
		expect(words(day("2027-01-18"))).toEqual({
			text: weekday("2027-01-18"),
			tone: "",
		});
		expect(words(day("2028-03-01")).text).toBe(
			formatDate(new Date("2028-03-01T12:00:00Z"), "UTC"),
		);
		// A date with an end is due at its end.
		expect(
			words({ time: false, start: "2027-01-01", end: "2027-01-15" }).text,
		).toBe("Today");
	});

	it("shows a time in the given zone, red when it has passed", () => {
		expect(words(at("2027-01-15T07:30:00Z"))).toEqual({
			text: `Today, ${time("2027-01-15T07:30:00Z")}`,
			tone: "late",
		});
		expect(words(at("2027-01-15T17:00:00Z"))).toEqual({
			text: `Today, ${time("2027-01-15T17:00:00Z")}`,
			tone: "today",
		});
		// 23:30 UTC is the next day in Berlin.
		expect(words(at("2027-01-15T23:30:00Z")).text).toBe(
			`${weekday("2027-01-16")}, ${time("2027-01-15T23:30:00Z")}`,
		);
	});
});

describe("another day for a date", () => {
	it("keeps the time of day over a change of summer time, and the length", () => {
		// 09:00 in Berlin in winter, moved past 28 March.
		expect(
			moveToDay(at("2027-03-27T08:00:00Z"), "2027-03-29", "Europe/Berlin"),
		).toEqual(at("2027-03-29T07:00:00Z"));
		expect(
			moveToDay(at("2027-03-29T07:00:00Z"), "2027-03-27", "Europe/Berlin"),
		).toEqual(at("2027-03-27T08:00:00Z"));
		expect(
			moveToDay(
				{ time: false, start: "2027-01-01", end: "2027-01-03" },
				"2027-01-10",
				"UTC",
			),
		).toEqual({ time: false, start: "2027-01-08", end: "2027-01-10" });
		expect(moveToDay(undefined, "2027-01-10", "UTC")).toEqual(
			day("2027-01-10"),
		);
	});
});

describe("choosing done and due", () => {
	const bare: DbSchema = { ...schema, roles: {} };
	const status = {
		id: "statusaaaaaa",
		name: "Status",
		type: "choice",
		options: [
			{ id: "opendaaaaaaa", name: "Open", colour: "gray" as const },
			{ id: "finishedaaaa", name: "Done", colour: "green" as const },
		],
	};

	it("guesses by name and type, and offers new columns", () => {
		expect(guessRoles(bare)).toEqual({ due: DUE, done: DONE });
		expect(guessRoles({ ...bare, columns: [status as never] })).toEqual({
			due: NEW,
			done: "statusaaaaaa:finishedaaaa",
		});
		expect(guessRoles({ ...bare, columns: [] })).toEqual({
			due: NEW,
			done: NEW,
		});
	});

	it("changes columns and roles, never an entry", () => {
		let n = 0;
		const commands = roleCommands(
			{ ...bare, columns: [{ id: DONE, name: "Due", type: "text" }] },
			{ due: NEW, done: NEW },
			() => `newcolumn${String(++n).padStart(3, "0")}`,
		);
		expect(commands.map((c) => c.op)).toEqual([
			"column.add",
			"column.add",
			"role.set",
			"role.set",
		]);
		expect(commands[0]).toMatchObject({ column: { name: "Due 2" } });
		expect(parseDbSchema(schema).ok).toBe(true);
	});

	it("says what was deleted or changed", () => {
		expect(missingWords(schema)).toEqual([]);
		expect(missingWords({ ...schema, columns: [] })).toEqual([
			"The column for “done” was deleted. Choose one again.",
			"The column for “due” was deleted. Choose one again.",
		]);
		expect(missingWords(bare)).toHaveLength(2);
	});
});
