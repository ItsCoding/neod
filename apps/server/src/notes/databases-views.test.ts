// Board, calendar and to-do lists on the real app, through the router.

import type { DbSchema, NotesDbPage } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { cid, entry, nid, setup } from "../../test/notes-databases.js";
import { appOfProcedure, kindOfProcedure } from "../access/map.js";
import { createNoteContentSource } from "./readers.js";

/** NOW of the app is 2027-01-15T08:00:00Z, a Friday. */
const TODAY = "2027-01-15";

const day = (start: string, end?: string) => ({
	time: false as const,
	start,
	...(end ? { end } : {}),
});

/** A list from the to-do template, with its columns. */
async function todoList(t: Awaited<ReturnType<typeof setup>>) {
	const id = await t.make("todo");
	const schema = await t.schemaOf(id);
	const done = schema.roles.done?.column as string;
	const due = schema.roles.due?.column as string;
	const task = (title: string, when?: string, ticked = false) =>
		t.add(id, title, {
			values: {
				...(when ? { [due]: day(when) } : {}),
				...(ticked ? { [done]: true } : {}),
			},
		});
	return { id, schema, done, due, task };
}

const titlesByGroup = (page: NotesDbPage) => {
	let at = 0;
	const found: Record<string, string[]> = {};
	for (const g of page.groups ?? []) {
		const end = at + (g.shown ?? g.count);
		found[String(g.key)] = page.entries.slice(at, end).map((e) => e.title);
		at = end;
	}
	return found;
};

describe("entries grouped by when they are due", () => {
	test("groups with counts, so many of each, and more of one", async () => {
		const t = await setup();
		const { id, task } = await todoList(t);
		for (const n of [1, 2, 3]) await task(`late ${n}`, `2027-01-0${n}`);
		await task("now", TODAY);
		await task("soon", "2027-01-22");
		await task("far", "2027-01-23");
		await task("whenever");
		await task("over", TODAY, true);

		const page = await t.list(id, { group: "due", perGroup: 2 });
		expect(page).toMatchObject({ day: TODAY, timeZone: "UTC", total: 8 });
		expect(page.groups?.map((g) => [g.key, g.count])).toEqual([
			["overdue", 3],
			["today", 1],
			["week", 1],
			["later", 1],
			["none", 1],
			["done", 1],
		]);
		expect(titlesByGroup(page)).toEqual({
			overdue: ["late 1", "late 2"],
			today: ["now"],
			week: ["soon"],
			later: ["far"],
			none: ["whenever"],
			done: ["over"],
		});

		const more = await t.list(id, {
			group: "due",
			groupKey: "overdue",
			cursor: page.groups?.[0]?.next as string,
		});
		expect(more.entries.map((e) => e.title)).toEqual(["late 3"]);
		expect(more.groups?.[0]).toMatchObject({ shown: 1, next: null });
	});

	test("today is the server's day, whatever the device's zone says", async () => {
		const t = await setup({ timeZone: "Pacific/Auckland" });
		const { id, task } = await todoList(t);
		await task("fifteenth", TODAY);
		t.app.clock.now = Date.parse("2027-01-15T11:30:00Z");
		const page = await t.list(id, { group: "due", timeZone: "UTC" });
		expect(page).toMatchObject({
			day: "2027-01-16",
			timeZone: "Pacific/Auckland",
		});
		expect(titlesByGroup(page).overdue).toEqual(["fifteenth"]);
	});

	test("a closed group is counted and not read; the answer says the server's time", async () => {
		const t = await setup();
		const { id, task } = await todoList(t);
		await task("open", TODAY);
		await task("over", TODAY, true);
		const page = await t.list(id, {
			group: "due",
			perGroup: 50,
			closed: ["done"],
		});
		expect(page.now).toBe(t.app.clock.now);
		expect(titlesByGroup(page)).toMatchObject({ today: ["open"], done: [] });
		expect(page.entries.map((e) => e.title)).toEqual(["open"]);
		expect(page.groups?.at(-1)).toMatchObject({ count: 1, shown: 0 });
		expect(page.total).toBe(2);
	});

	test("a view of kind todo groups so by itself", async () => {
		const t = await setup();
		const { id, task } = await todoList(t);
		await task("one", TODAY);
		const view = { id: nid(), name: "List", kind: "todo" };
		await t.apply(id, { op: "view.add", view });
		const page = await t.list(id, { view: view.id });
		expect(titlesByGroup(page).today).toEqual(["one"]);
	});
});

describe("a board", () => {
	test("has the group of cards without a choice first, also when empty", async () => {
		const t = await setup();
		const id = await t.make("board");
		const schema = (await t.schemaOf(id)) as DbSchema;
		const status = schema.columns[0]?.id as string;
		const idea = schema.columns[0]?.options?.[0]?.id as string;
		const view = { id: nid(), name: "Board", kind: "board", groupBy: status };
		await t.apply(id, { op: "view.add", view });
		await t.add(id, "one", { values: { [status]: idea } });

		const empty = await t.list(id, { view: view.id, perGroup: 50 });
		expect(empty.groups?.[0]).toMatchObject({ key: null, count: 0 });
		await t.add(id, "two");
		const page = await t.list(id, { view: view.id, perGroup: 50 });
		expect(page.entries.map((e) => e.title)).toEqual(["two", "one"]);
		expect(page.groups?.map((g) => g.count)).toEqual([1, 1, 0, 0, 0, 0]);
	});
});

describe("range", () => {
	const at = (instant: string) => ({
		time: true as const,
		start: Date.parse(instant),
	});

	async function calendar(timeZone = "Europe/Berlin") {
		const t = await setup({ timeZone });
		const list = await todoList(t);
		const put = (title: string, value?: object, ticked = false) =>
			t.add(list.id, title, {
				values: {
					...(value ? { [list.due]: value as never } : {}),
					...(ticked ? { [list.done]: true } : {}),
				},
			});
		const range = (more: Record<string, unknown> = {}) =>
			t.dbs.range({
				id: list.id,
				column: list.due,
				from: "2027-03-01",
				to: "2027-03-31",
				...more,
			});
		return { t, ...list, put, range };
	}

	test("what touches the days, by date, and how many have none", async () => {
		const c = await calendar();
		await c.put("before", day("2027-02-28"));
		await c.put("into", day("2027-02-20", "2027-03-02"));
		// 00:30 on the 1st in Berlin, still February in UTC.
		await c.put("night", at("2027-02-28T23:30:00Z"));
		await c.put("after the clocks", at("2027-03-31T21:30:00Z"));
		await c.put("april", at("2027-03-31T22:30:00Z"));
		await c.put("done", day("2027-03-10"), true);
		await c.put("undated");
		const found = await c.range();
		expect(found.entries.map((e) => e.title)).toEqual([
			"into",
			"night",
			"done",
			"after the clocks",
		]);
		expect(found).toMatchObject({
			more: false,
			undated: 1,
			day: TODAY,
			timeZone: "Europe/Berlin",
		});
	});

	test("the view's filter, the place's filter and a search narrow it; the limit says there is more", async () => {
		const c = await calendar();
		await c.put("alpha", day("2027-03-01"));
		await c.put("beta", day("2027-03-02"));
		await c.put("gamma", day("2027-03-03"), true);
		await c.put("delta");
		const open = nid();
		await c.t.apply(c.id, {
			op: "view.add",
			view: {
				id: open,
				name: "Open",
				kind: "table",
				filter: {
					match: "all",
					conditions: [{ column: c.done, op: "is", value: false }],
				},
			},
		});
		expect((await c.range({ view: open })).entries.map((e) => e.title)).toEqual(
			["alpha", "beta"],
		);
		expect(await c.range({ search: "et" })).toMatchObject({
			entries: [{ title: "beta" }],
			undated: 0,
		});
		const extra = {
			match: "all",
			conditions: [{ column: "title", op: "contains", value: "a" }],
		};
		const cut = await c.range({ extra, limit: 2 });
		expect(cut.entries.map((e) => e.title)).toEqual(["alpha", "beta"]);
		expect(cut).toMatchObject({ more: true, undated: 1 });
	});

	test("an unsaved filter takes the view's place; the entries without a date come when asked", async () => {
		const c = await calendar();
		await c.put("alpha", day("2027-03-01"));
		await c.put("gamma", day("2027-03-03"), true);
		await c.put("delta");
		await c.put("epsilon");
		const done = (value: boolean) => ({
			match: "all" as const,
			conditions: [{ column: c.done, op: "is", value }],
		});
		expect(
			(await c.range({ filter: done(true) })).entries.map((e) => e.title),
		).toEqual(["gamma"]);
		expect((await c.range()).without).toBeUndefined();
		const asked = await c.range({ without: 1 });
		expect(asked.without?.map((e) => e.title)).toEqual(["delta"]);
		expect(asked.undated).toBe(2);
	});

	test("refuses a column that is gone or holds no date, a deleted view, and days the wrong way round", async () => {
		const c = await calendar();
		await expect(c.range({ column: c.done })).rejects.toThrow(/no dates/);
		await expect(c.range({ column: nid() })).rejects.toThrow(/was deleted/);
		await expect(c.range({ view: nid() })).rejects.toThrow(/view was deleted/);
		await expect(c.range({ to: "2027-02-01" })).rejects.toThrow(/Ends before/);
		await expect(c.range({ from: "2027-02-30" })).rejects.toThrow();
		await expect(c.range({ limit: 501 })).rejects.toThrow();
	});

	test("reads only", () => {
		expect(
			appOfProcedure("notes.db.range", undefined, {
				targetOf: () => undefined,
			}),
		).toBe("notes");
		expect(kindOfProcedure("notes.db.range", "query")).toBe("view");
	});
});

describe("tick", () => {
	const tick = (
		t: Awaited<ReturnType<typeof setup>>,
		id: string,
		entryId: string,
		done: boolean,
		commandId = cid(),
	) => t.dbs.tick({ id, entryId, done, commandId });

	/** A project board: done is one choice of "Status". */
	async function board() {
		const t = await setup();
		const id = await t.make("board");
		const schema = await t.schemaOf(id);
		const status = schema.columns[0]?.id as string;
		const [idea, , doing, , done] = (schema.columns[0]?.options ?? []).map(
			(o) => o.id,
		) as [string, string, string, string, string];
		const value = async (entryId: string) =>
			(await t.read(id, entryId)).values[status] ?? null;
		const set = (entryId: string, option: string) =>
			t.apply(id, {
				op: "entry.set",
				entry: entryId,
				column: status,
				value: option,
			});
		return { t, id, status, idea, doing, done, value, set };
	}

	test("ticks a box and takes the tick away; sent twice it is done once; no audit line", async () => {
		const t = await setup();
		const list = await todoList(t);
		const one = await list.task("one");
		const command = cid();
		const audits = t.audits().length;
		const first = await tick(t, list.id, one, true, command);
		expect(first).toMatchObject({
			skipped: [],
			entries: [{ id: one, values: { [list.done]: true } }],
		});
		await tick(t, list.id, one, false);
		expect(await tick(t, list.id, one, true, command)).toEqual(first);
		expect((await t.read(list.id, one)).values).toEqual({});
		expect(t.audits()).toHaveLength(audits);
	});

	test("what is so already changes nothing", async () => {
		const t = await setup();
		const list = await todoList(t);
		const one = await list.task("one");
		const { rev } = await t.dbs.get({ id: list.id });
		expect(await tick(t, list.id, one, false)).toMatchObject({
			rev,
			inverses: [],
			entries: [{ id: one }],
		});
		expect((await t.dbs.get({ id: list.id })).rev).toBe(rev);
	});

	test("a choice: unticking puts back the choice from before, also right after it was chosen", async () => {
		const b = await board();
		const one = await b.t.add(b.id, "one", {
			values: { [b.status]: b.idea },
		});
		// Typing within ten minutes is one line in the history: the tick is one of its own.
		await b.set(one, b.doing);
		await tick(b.t, b.id, one, true);
		expect(await b.value(one)).toBe(b.done);
		await tick(b.t, b.id, one, false);
		expect(await b.value(one)).toBe(b.doing);
	});

	test("a choice: the step to done by hand, within minutes of other steps, gives the one right before it", async () => {
		const b = await board();
		const one = await b.t.add(b.id, "one", { values: { [b.status]: b.idea } });
		await b.set(one, b.doing);
		await b.set(one, b.done);
		await tick(b.t, b.id, one, false);
		expect(await b.value(one)).toBe(b.doing);
		// Again from another window, after going back and forth.
		await b.set(one, b.idea);
		await b.t.start().dbs.change({
			id: b.id,
			commandId: cid(),
			commands: [
				{ op: "entry.set", entry: one, column: b.status, value: b.done },
			],
		});
		await tick(b.t, b.id, one, false);
		expect(await b.value(one)).toBe(b.idea);
	});

	test("a choice: also after the step to done was undone and redone", async () => {
		const b = await board();
		const one = await b.t.add(b.id, "one", { values: { [b.status]: b.idea } });
		await b.set(one, b.doing);
		const undo = (inverses: unknown[]) =>
			b.t.dbs.change({
				id: b.id,
				commandId: cid(),
				commands: inverses,
				undo: true,
			});
		const ticked = await b.set(one, b.done);
		const undone = await undo(ticked.inverses);
		expect(await b.value(one)).toBe(b.doing);
		await undo(undone.inverses);
		expect(await b.value(one)).toBe(b.done);
		await tick(b.t, b.id, one, false);
		expect(await b.value(one)).toBe(b.doing);
	});

	test("a choice: without one from before it is emptied", async () => {
		const b = await board();
		const fresh = await b.t.add(b.id, "made done", {
			values: { [b.status]: b.done },
		});
		await tick(b.t, b.id, fresh, false);
		expect(await b.value(fresh)).toBeNull();

		const other = await b.t.add(b.id, "other", {
			values: { [b.status]: b.doing },
		});
		await tick(b.t, b.id, other, true);
		await b.t.apply(b.id, {
			op: "option.delete",
			column: b.status,
			option: b.doing,
		});
		await tick(b.t, b.id, other, false);
		expect(await b.value(other)).toBeNull();
	});

	test("its undo puts back what was there, and leaves what another device changed since", async () => {
		const b = await board();
		const one = await b.t.add(b.id, "one", { values: { [b.status]: b.idea } });
		const two = await b.t.add(b.id, "two", { values: { [b.status]: b.idea } });
		const first = await tick(b.t, b.id, one, true);
		const second = await tick(b.t, b.id, two, true);
		await b.set(two, b.doing);
		const undo = (inverses: unknown[]) =>
			b.t.dbs.change({
				id: b.id,
				commandId: cid(),
				commands: inverses,
				undo: true,
			});
		await undo(first.inverses);
		expect(await b.value(one)).toBe(b.idea);
		expect(await undo(second.inverses)).toMatchObject({
			skipped: [{ code: "changed" }],
		});
		expect(await b.value(two)).toBe(b.doing);
	});

	test.each([
		["the column was deleted", /column for “done” was deleted/],
		["the choice was deleted", /choice for “done” was deleted/],
		["the column holds text now", /column for “done” was changed/],
		["no column is chosen", /no “done” yet/],
	])(
		"is refused in plain words when %s, and nothing changes",
		async (what, message) => {
			const b = await board();
			const one = await b.t.add(b.id, "one", {
				values: { [b.status]: b.idea },
			});
			const ticked = await b.t.add(b.id, "two");
			const before = await tick(b.t, b.id, ticked, true);
			if (what === "the column was deleted")
				await b.t.apply(b.id, { op: "column.delete", column: b.status });
			else if (what === "the choice was deleted")
				await b.t.apply(b.id, {
					op: "option.delete",
					column: b.status,
					option: b.done,
				});
			else if (what === "the column holds text now") {
				const plan = await b.t.dbs.planType({
					id: b.id,
					columnId: b.status,
					to: { type: "text" },
				});
				await b.t.apply(b.id, {
					op: "column.changeType",
					column: b.status,
					to: plan.to,
				});
			} else
				await b.t.apply(b.id, { op: "role.set", role: "done", value: null });
			const { rev } = await b.t.dbs.get({ id: b.id });
			const values = (await b.t.read(b.id, one)).values;
			for (const done of [true, false])
				await expect(tick(b.t, b.id, one, done)).rejects.toThrow(message);
			expect((await b.t.dbs.get({ id: b.id })).rev).toBe(rev);
			expect((await b.t.read(b.id, one)).values).toEqual(values);
			// The undo of the earlier tick does no harm either.
			await b.t.dbs.change({
				id: b.id,
				commandId: cid(),
				commands: before.inverses,
				undo: true,
			});
		},
	);

	test("refuses a deleted entry, one that is not there, and a database in the trash", async () => {
		const t = await setup();
		const list = await todoList(t);
		const one = await list.task("one");
		await t.apply(list.id, { op: "entry.delete", entry: one, at: 0 });
		await expect(tick(t, list.id, one, true)).rejects.toThrow(/was deleted/);
		await expect(tick(t, list.id, nid(), true)).rejects.toThrow(/not there/);
		await t.notes.trash({ id: list.id });
		await expect(tick(t, list.id, one, true)).rejects.toThrow(/in the trash/);
		expect(kindOfProcedure("notes.db.tick", "mutation")).toBe("change");
		expect(
			appOfProcedure("notes.db.tick", undefined, {
				targetOf: () => undefined,
			}),
		).toBe("notes");
	});
});

describe("todos", () => {
	const at = (instant: string) => ({
		time: true as const,
		start: Date.parse(instant),
	});

	test("over all lists what is not done and has a date, the earliest first", async () => {
		const t = await setup();
		const one = await todoList(t);
		const two = await todoList(t);
		await t.notes.rename({ id: two.id, title: "House" });
		await one.task("late", "2027-01-13");
		await two.task("later than late", "2027-01-14");
		await two.task("oldest", "2027-01-01");
		await one.task("now", TODAY);
		await one.task("in seven", "2027-01-22");
		await one.task("in eight", "2027-01-23");
		await one.task("no date");
		await one.task("done", TODAY, true);
		const gone = await one.task("deleted", TODAY);
		await t.apply(one.id, { op: "entry.delete", entry: gone, at: 0 });
		const passed = await t.add(two.id, "passed", {
			values: { [two.due]: at("2027-01-15T07:00:00Z") },
		});
		await t.add(two.id, "tonight", {
			values: { [two.due]: at("2027-01-15T20:00:00Z") },
		});

		const found = await t.dbs.todos({});
		expect(found).toMatchObject({
			day: TODAY,
			timeZone: "UTC",
			lists: [
				{ id: one.id, title: "Jobs" },
				{ id: two.id, title: "House" },
			],
			counts: { overdue: 4, today: 2, week: 1 },
		});
		expect(found.overdue.map((i) => [i.title, i.overdueDays])).toEqual([
			["oldest", 14],
			["late", 2],
			["later than late", 1],
			["passed", 0],
		]);
		expect(found.overdue[3]).toEqual({
			databaseId: two.id,
			list: "House",
			entryId: passed,
			title: "passed",
			due: at("2027-01-15T07:00:00Z"),
			overdueDays: 0,
			pageId: null,
		});
		expect(found.today.map((i) => i.title)).toEqual(["now", "tonight"]);
		expect(found.week.map((i) => i.title)).toEqual(["in seven"]);
		expect((await t.dbs.todos({ days: 8 })).counts.week).toBe(2);
	});

	test("follows every change, also of the clock", async () => {
		const t = await setup();
		const list = await todoList(t);
		const one = await list.task("one", TODAY);
		expect((await t.dbs.todos({})).counts.today).toBe(1);
		await t.dbs.tick({
			id: list.id,
			entryId: one,
			done: true,
			commandId: cid(),
		});
		expect((await t.dbs.todos({})).counts.today).toBe(0);
		await t.dbs.tick({
			id: list.id,
			entryId: one,
			done: false,
			commandId: cid(),
		});
		await t.apply(list.id, {
			op: "entry.set",
			entry: one,
			column: "title",
			value: "renamed",
		});
		t.app.clock.now += 86_400_000;
		expect((await t.dbs.todos({})).overdue).toMatchObject([
			{ title: "renamed", overdueDays: 1 },
		]);
	});

	test("leaves out lists in the trash and lists without done or due", async () => {
		const t = await setup();
		const folder = await t.notes.create({
			parentId: null,
			kind: "folder",
			title: "F",
		});
		const inFolder = await t.make("todo", folder.id);
		const lost = await todoList(t);
		await lost.task("lost", TODAY);
		await t.make("empty");
		expect((await t.dbs.todos({})).lists.map((l) => l.id)).toEqual([
			inFolder,
			lost.id,
		]);
		await t.notes.trash({ id: folder.id });
		await t.apply(lost.id, { op: "column.delete", column: lost.done });
		expect(await t.dbs.todos({})).toMatchObject({
			lists: [],
			today: [],
			counts: { overdue: 0, today: 0, week: 0 },
		});
	});

	test("a choice as done; at most fifty of each, with the whole count", async () => {
		const t = await setup();
		const id = await t.make("board");
		const schema = await t.schemaOf(id);
		const status = schema.columns[0]?.id as string;
		const finished = schema.roles.done?.option as string;
		const due = schema.roles.due?.column as string;
		await t.apply(
			id,
			...Array.from(
				{ length: 60 },
				(_, i) =>
					({
						op: "entry.add",
						entry: entry(`e${i}`, {
							values: {
								[due]: day(TODAY),
								...(i < 5 ? { [status]: finished } : {}),
							},
						}),
					}) as const,
			),
		);
		const found = await t.dbs.todos({});
		expect(found.counts.today).toBe(55);
		expect(found.today).toHaveLength(50);
		expect(found.today[0]?.title).toBe("e5");
	});

	test("reads only", () => {
		expect(
			appOfProcedure("notes.db.todos", undefined, {
				targetOf: () => undefined,
			}),
		).toBe("notes");
		expect(kindOfProcedure("notes.db.todos", "query")).toBe("view");
	});
});

describe("quickAdd", () => {
	type T = Awaited<ReturnType<typeof setup>>;
	const quick = (t: T, title: string, more: Record<string, unknown> = {}) =>
		t.dbs.quickAdd({ title, commandId: cid(), ...more });
	const titles = async (t: T, id: string) =>
		(await t.list(id)).entries.map((e) => e.title);

	test("adds at the end of the list given, with its date; the audit names no text", async () => {
		const t = await setup();
		const list = await todoList(t);
		await list.task("first");
		const added = await quick(t, "  Buy secret thing ", {
			id: list.id,
			due: day(TODAY),
		});
		expect(added).toMatchObject({
			databaseId: list.id,
			list: "Jobs",
			newList: false,
			entries: [
				{ title: "Buy secret thing", values: { [list.due]: day(TODAY) } },
			],
		});
		expect(added.entryId).toBe(added.entries[0]?.id);
		expect(await titles(t, list.id)).toEqual(["first", "Buy secret thing"]);
		expect(t.audits().at(-1)).toBe("notes.db.entry.create");
		expect(
			JSON.stringify(t.db.$client.prepare("select * from audit").all()),
		).not.toContain("secret");
		await t.dbs.change({
			id: list.id,
			commandId: cid(),
			commands: added.inverses,
			undo: true,
		});
		expect(await titles(t, list.id)).toEqual(["first"]);
	});

	test("two devices at once without a list make one “To-dos”", async () => {
		const t = await setup();
		const other = t.start();
		const [a, b] = await Promise.all([
			quick(t, "one"),
			other.dbs.quickAdd({ title: "two", commandId: cid() }),
		]);
		expect(a.databaseId).toBe(b.databaseId);
		expect([a.newList, b.newList]).toEqual([true, false]);
		expect(a.list).toBe("To-dos");
		expect(await t.node(a.databaseId)).toMatchObject({
			parentId: null,
			title: "To-dos",
			database: true,
		});
		expect(t.count("note_database")).toBe(1);
		expect(await titles(t, a.databaseId)).toEqual(["one", "two"]);
		expect(t.audits().filter((a) => a === "notes.db.create")).toHaveLength(1);
	});

	test("goes into the list used last, also after a restart", async () => {
		const t = await setup();
		const one = await todoList(t);
		const two = await todoList(t);
		expect((await quick(t, "a")).databaseId).toBe(one.id);
		await quick(t, "b", { id: two.id });
		expect(
			(await t.start().dbs.quickAdd({ title: "c", commandId: cid() }))
				.databaseId,
		).toBe(two.id);
	});

	test.each(["trashed", "deleted for good", "without done"])(
		"takes the first to-do list when the last one is %s",
		async (what) => {
			const t = await setup();
			const one = await todoList(t);
			const two = await todoList(t);
			await quick(t, "a", { id: two.id });
			if (what === "without done")
				await t.apply(two.id, { op: "role.set", role: "done", value: null });
			else await t.notes.trash({ id: two.id });
			if (what === "deleted for good")
				await t.notes.deleteForever({ id: two.id });
			expect((await quick(t, "b")).databaseId).toBe(one.id);
		},
	);

	test("a request sent again adds nothing", async () => {
		const t = await setup();
		const request = { title: "once", commandId: cid() };
		const first = await t.dbs.quickAdd(request);
		expect(await t.dbs.quickAdd(request)).toEqual(first);
		expect(await t.start().dbs.quickAdd(request)).toEqual(first);
		expect(t.count("note_entry")).toBe(1);
		expect(t.count("note_database")).toBe(1);
	});

	test("deleting an entry for good leaves nothing of it in what is remembered, and the request still counts", async () => {
		const t = await setup();
		const list = await todoList(t);
		const request = { id: list.id, title: "forget me", commandId: cid() };
		const first = await t.dbs.quickAdd(request);
		await t.apply(list.id, { op: "entry.delete", entry: first.entryId, at: 0 });
		await t.apply(list.id, { op: "entry.purge", entry: first.entryId });
		expect(await t.dbs.quickAdd(request)).toMatchObject({
			entryId: first.entryId,
			entries: [],
			inverses: [],
		});
		expect(t.count("note_entry")).toBe(0);
	});

	test("is refused in plain words, and nothing is made", async () => {
		const t = await setup();
		const list = await todoList(t);
		const empty = await t.make("empty");
		await expect(quick(t, "x", { id: empty, due: day(TODAY) })).rejects.toThrow(
			/no due date/,
		);
		await expect(quick(t, "x", { id: nid() })).rejects.toThrow(/No such/);
		await expect(quick(t, "  ")).rejects.toThrow();
		await t.notes.trash({ id: list.id });
		await expect(quick(t, "x", { id: list.id })).rejects.toThrow(
			/in the trash/,
		);
		expect(t.count("note_entry")).toBe(0);
		// Without a date any database will do.
		expect((await quick(t, "x", { id: empty })).databaseId).toBe(empty);
	});

	test("changes something", () => {
		expect(
			appOfProcedure("notes.db.quickAdd", undefined, {
				targetOf: () => undefined,
			}),
		).toBe("notes");
		expect(kindOfProcedure("notes.db.quickAdd", "mutation")).toBe("change");
	});
});

describe("fromList", () => {
	type T = Awaited<ReturnType<typeof setup>>;
	const blocks = [
		{
			type: "p",
			children: [
				{ text: "Call " },
				{
					type: "a",
					url: "https://example.com",
					children: [{ text: "the office", bold: true }],
				},
			],
		},
		{
			type: "p",
			indent: 1,
			listStyleType: "disc",
			children: [{ text: "secret detail" }],
		},
	];
	const request = (more: Record<string, unknown> = {}) => ({
		parentId: null,
		title: "Errands",
		items: [
			{ title: "Water plants", done: false },
			{ title: "Call the office", done: true, content: blocks },
			{ title: "Post", done: false, content: [blocks[1]] },
		],
		commandId: cid(),
		...more,
	});
	const contentOf = (t: T, pageId: string) =>
		createNoteContentSource(t.app.store).slateJson(pageId);
	const counts = (t: T) =>
		[
			"note",
			"note_database",
			"note_entry",
			"note_update",
			"note_snapshot",
			"note_database_request",
		].map((table) => t.count(table));

	test("makes a to-do list in the order of the items, with pages for those that hold more", async () => {
		const t = await setup();
		const folder = await t.notes.create({
			parentId: null,
			kind: "folder",
			title: "Home",
		});
		const made = await t.dbs.fromList(request({ parentId: folder.id }));
		const info = await t.dbs.get({ id: made.id });
		const schema = info.schema as DbSchema;
		expect(made).toEqual({
			id: made.id,
			viewId: schema.views[0]?.id,
			rev: info.rev,
			stamp: expect.any(String),
		});
		expect(await t.node(made.id)).toMatchObject({
			parentId: folder.id,
			title: "Errands",
			database: true,
		});
		const { entries } = await t.list(made.id);
		const done = schema.roles.done?.column as string;
		expect(entries.map((e) => [e.title, e.values[done] ?? false])).toEqual([
			["Water plants", false],
			["Call the office", true],
			["Post", false],
		]);
		expect(entries[0]?.pageId).toBeNull();
		const page = entries[1]?.pageId as string;
		expect(await contentOf(t, page)).toEqual(blocks);
		expect(await t.node(page)).toMatchObject({
			parentId: made.id,
			entryOf: made.id,
			title: "Call the office",
		});
		expect(await t.found("secret detail")).toContain(page);
		expect(t.audits()).toEqual(["notes.db.create", "notes.db.entry.create"]);
		expect(
			JSON.stringify(t.db.$client.prepare("select * from audit").all()),
		).not.toMatch(/office|secret|Errands/);
	});

	test("sent again makes no second one, also after a restart, unless something was deleted in it", async () => {
		const t = await setup();
		const sent = request();
		const made = await t.dbs.fromList(sent);
		expect(await t.dbs.fromList(sent)).toEqual(made);
		expect(await t.start().dbs.fromList(sent)).toEqual(made);
		const [first] = (await t.list(made.id)).entries;
		const entryId = first?.id as string;
		await t.apply(made.id, { op: "entry.delete", entry: entryId, at: 0 });
		await t.apply(made.id, { op: "entry.purge", entry: entryId });
		// changed since: it is somebody's by now, and the request gets one of its own
		expect((await t.dbs.fromList(sent)).id).not.toBe(made.id);
		expect(t.count("note_database")).toBe(2);
	});

	test("takes 1,000 items and no more, titles of 200 characters and no longer", async () => {
		const t = await setup();
		const items = (n: number) =>
			Array.from({ length: n }, (_, i) => ({ title: `${i}`, done: false }));
		for (const bad of [
			items(1001),
			[],
			[{ title: "x".repeat(201), done: false }],
			[{ title: " ", done: false }],
		])
			await expect(t.dbs.fromList(request({ items: bad }))).rejects.toThrow();
		expect(t.count("note")).toBe(0);
		const made = await t.dbs.fromList(request({ items: items(1000) }));
		expect((await t.dbs.get({ id: made.id })).stats.live).toBe(1000);
		expect((await t.list(made.id)).entries[0]?.title).toBe("0");
	});

	test("refuses content that is no page content, and a parent that is no folder, saying nothing of the text", async () => {
		const t = await setup();
		let deep: unknown = { text: "secret" };
		for (let i = 0; i < 80; i++) deep = { type: "p", children: [deep] };
		for (const content of [
			[{ text: "secret" }],
			[{ type: "p" }],
			[{ type: "p", children: [] }],
			[{ type: "p", children: ["secret"] }],
			[{ children: [{ text: "secret" }] }],
			[deep],
		]) {
			const failed = t.dbs.fromList(
				request({ items: [{ title: "x", done: false, content }] }),
			);
			await expect(failed).rejects.toThrow(/cannot be a page/);
			await expect(failed).rejects.not.toThrow(/secret/);
		}
		const page = await t.notes.create({
			parentId: null,
			kind: "page",
			title: "p",
		});
		await expect(
			t.dbs.fromList(request({ parentId: page.id })),
		).rejects.toThrow(/folder/);
		expect(t.count("note")).toBe(1);
		expect(t.count("note_database")).toBe(0);
	});

	test("a failure in the middle leaves no database and no pages; the same request then works", async () => {
		const t = await setup();
		const before = counts(t);
		// The second page cannot be saved.
		t.db.$client.exec(
			`create trigger full before insert on note_snapshot
				when (select count(*) from note_snapshot) >= 1
				begin select raise(abort, 'the disk is full'); end`,
		);
		const sent = request();
		await expect(t.dbs.fromList(sent)).rejects.toThrow(/nothing was made/);
		expect(counts(t)).toEqual(before);
		expect(t.audits()).toEqual([]);
		t.db.$client.exec("drop trigger full");
		const made = await t.dbs.fromList(sent);
		const { entries } = await t.list(made.id);
		expect(entries).toHaveLength(3);
		expect(await contentOf(t, entries[2]?.pageId as string)).toEqual([
			blocks[1],
		]);
	});

	test("many pages are made in slices that let others work, and still all at once", async () => {
		const t = await setup();
		const items = Array.from({ length: 200 }, (_, i) => ({
			title: `${i}`,
			done: false,
			content: [blocks[1]],
		}));
		const sent = request({ items });
		/** What another request would have found each time it got its turn. */
		const seen: number[] = [];
		let done = false;
		const other = () => {
			if (done) return;
			seen.push(t.count("note"));
			setImmediate(other);
		};
		setImmediate(other);
		const [first, second] = await Promise.all([
			t.dbs.fromList(sent),
			t.dbs.fromList(sent),
		]);
		done = true;
		expect(seen.length).toBeGreaterThan(5);
		expect(new Set(seen)).toEqual(new Set([0]));
		// Sent twice at once it is made once.
		expect(second).toEqual(first);
		expect(t.count("note_database")).toBe(1);
		const { entries } = await t.list(first.id);
		const page = entries[0]?.pageId as string;
		expect(await contentOf(t, page)).toEqual([blocks[1]]);
		expect(await t.found("secret detail")).toContain(page);
	});

	test("changes something", () => {
		expect(
			appOfProcedure("notes.db.fromList", undefined, {
				targetOf: () => undefined,
			}),
		).toBe("notes");
		expect(kindOfProcedure("notes.db.fromList", "mutation")).toBe("change");
	});
});

describe("live", () => {
	test("tick and quickAdd are told with the id the device chose", async () => {
		const t = await setup();
		const list = await todoList(t);
		const one = await list.task("one");
		const seen: unknown[] = [];
		const { rev } = await t.dbs.get({ id: list.id });
		const watch = t.databases.watch(list.id, rev, (event) =>
			seen.push("reset" in event ? "reset" : event.commandId),
		);
		await t.dbs.tick({
			id: list.id,
			entryId: one,
			done: true,
			commandId: "ticked-000001",
		});
		await t.dbs.quickAdd({
			id: list.id,
			title: "two",
			commandId: "added-000001",
		});
		watch.stop();
		expect(seen).toEqual(["ticked-000001", "added-000001"]);
	});
});
