// What the Today tile of the Overview needs beside the to-dos themselves: where a new one goes, when the answer stops
// being true by time alone, and a word when something changed.

import { describe, expect, test } from "vitest";
import { cid, setup } from "../../test/notes-databases.js";
import { NOW } from "../../test/notes-today.js";
import { appOfProcedure, kindOfProcedure } from "../access/map.js";
import { PRESET, writePolicy } from "../access/policy.js";

/** NOW of the app is 2027-01-15T08:00:00Z, a Friday. */
const TODAY = "2027-01-15";
const day = (start: string) => ({ time: false as const, start });
const at = (instant: string) => ({
	time: true as const,
	start: Date.parse(instant),
});

type T = Awaited<ReturnType<typeof setup>>;

async function todoList(t: T, title: string) {
	const id = await t.make("todo");
	await t.notes.rename({ id, title });
	const due = (await t.schemaOf(id)).roles.due?.column as string;
	const task = (name: string, when: object) =>
		t.add(id, name, { values: { [due]: when as never } });
	return { id, due, task };
}

describe("where a new to-do goes", () => {
	test("none while there is no list; then the first; then the one added to last", async () => {
		const t = await setup();
		expect((await t.dbs.todos({})).addsTo).toBeNull();
		const one = await todoList(t, "Jobs");
		const two = await todoList(t, "House");
		expect((await t.dbs.todos({})).addsTo).toEqual({
			id: one.id,
			title: "Jobs",
		});
		await t.dbs.quickAdd({ id: two.id, title: "x", commandId: cid() });
		expect((await t.dbs.todos({})).addsTo).toEqual({
			id: two.id,
			title: "House",
		});
		await t.notes.trash({ id: two.id });
		expect((await t.dbs.todos({})).addsTo).toEqual({
			id: one.id,
			title: "Jobs",
		});
	});
});

describe("when the answer stops being true by time alone", () => {
	test("is the server's next midnight", async () => {
		const t = await setup({ timeZone: "Europe/Berlin" });
		const list = await todoList(t, "Jobs");
		await list.task("whole day", day(TODAY));
		expect(await t.dbs.todos({})).toMatchObject({
			now: NOW,
			nextChange: Date.parse("2027-01-15T23:00:00Z"),
		});
	});

	test("or just after the next time of today, when that one is overdue", async () => {
		const t = await setup();
		const one = await todoList(t, "Jobs");
		const two = await todoList(t, "House");
		await one.task("passed", at("2027-01-15T07:00:00Z"));
		await one.task("evening", at("2027-01-15T20:00:00Z"));
		await two.task("noon", at("2027-01-15T12:00:00Z"));
		await two.task("tomorrow early", at("2027-01-16T00:30:00Z"));
		const first = await t.dbs.todos({});
		expect(first.nextChange).toBe(Date.parse("2027-01-15T12:00:00Z") + 1);
		t.app.clock.now = first.nextChange;
		const then = await t.dbs.todos({});
		expect(then.overdue.map((i) => i.title)).toEqual(["passed", "noon"]);
		expect(then.nextChange).toBe(Date.parse("2027-01-15T20:00:00Z") + 1);
	});
});

describe("the page of an entry", () => {
	test("is named when it has one that is not in the trash", async () => {
		const t = await setup();
		const list = await todoList(t, "Jobs");
		const entryId = await list.task("one", day(TODAY));
		const page = async () => (await t.dbs.todos({})).today[0]?.pageId;
		expect(await page()).toBeNull();
		const { pageId } = await t.dbs.openPage({ id: list.id, entryId });
		expect(await page()).toBe(pageId);
		await t.notes.trash({ id: pageId });
		expect(await page()).toBeNull();
	});
});

describe("word of a change", () => {
	/** The subscription of a tile, and the next word of it. */
	async function listening(t: T) {
		const stream = (await t.dbs.todosChanged()) as AsyncIterable<unknown>;
		const iterator = stream[Symbol.asyncIterator]();
		// Once at the start, so that a device that was away reads anew.
		await iterator.next();
		return iterator;
	}

	test("comes once for a burst of changes: entries, a new list, a new name, the trash", async () => {
		const t = await setup();
		const list = await todoList(t, "Jobs");
		const heard = await listening(t);
		const said = async (change: () => Promise<unknown>) => {
			const word = heard.next();
			await change();
			await expect(word).resolves.toMatchObject({ done: false });
		};
		let entryId = "";
		await said(async () => {
			entryId = await list.task("one", day(TODAY));
			await list.task("two", day(TODAY));
		});
		await said(() =>
			t.dbs.tick({ id: list.id, entryId, done: true, commandId: cid() }),
		);
		await said(() => t.notes.rename({ id: list.id, title: "Other" }));
		await said(() => t.make("todo"));
		await said(() => t.notes.trash({ id: list.id }));
		await said(() => t.notes.restore({ id: list.id }));
		await heard.return?.();
	});

	test("is not said for the text of a page", async () => {
		const t = await setup();
		const page = await t.notes.create({
			parentId: null,
			kind: "page",
			title: "p",
		});
		const heard = await listening(t);
		let words = 0;
		const word = heard.next().then(() => words++);
		t.type(page.id, "typing along");
		await new Promise((resolve) => setTimeout(resolve, 600));
		expect(words).toBe(0);
		await t.make("todo");
		await word;
		expect(words).toBe(1);
		await heard.return?.();
	});

	test("is a read of Notes: a view only network hears it, a network without Notes does not", async () => {
		expect(
			appOfProcedure("notes.db.todosChanged", undefined, {
				targetOf: () => undefined,
			}),
		).toBe("notes");
		expect(kindOfProcedure("notes.db.todosChanged", "subscription")).toBe(
			"view",
		);
		const t = await setup();
		const level = (lan: "hidden" | "view") => {
			const policy = structuredClone(PRESET);
			policy.levels.notes.lan = lan;
			writePolicy(t.db, policy, "owner", NOW);
		};
		level("view");
		await (await listening(t)).return?.();
		level("hidden");
		await expect(listening(t)).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

describe("what a to-do says about its reminder", () => {
	test("the cell of the reminder column comes along, and nothing without one", async () => {
		const t = await setup();
		const list = await todoList(t, "Jobs");
		const reminder = (await t.schemaOf(list.id)).roles.reminder
			?.column as string;
		const value = { repeat: { every: "day", from: "due" } };
		await t.add(list.id, "Water", {
			values: { [list.due]: day(TODAY), [reminder]: value },
		});
		await list.task("Sweep", day("2027-01-16"));
		const todos = await t.dbs.todos({});
		expect(todos.today[0]?.reminder).toEqual(value);
		expect(todos.week[0]).not.toHaveProperty("reminder");
	});
});
