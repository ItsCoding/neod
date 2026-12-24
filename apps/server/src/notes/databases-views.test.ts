// Board, calendar and to-do lists on the real app, through the router.

import type { DbSchema, NotesDbPage } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { nid, setup } from "../../test/notes-databases.js";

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
