// What the lists' own procedures (`todos`, `range`, `tick`, `quickAdd`, `fromList`) do for who may not do all: a view
// only network, a network without Notes, wrong input, and the search of the Assistant and of API tokens.

import { describe, expect, test } from "vitest";
import { cid, setup } from "../../test/notes-databases.js";
import { NOW } from "../../test/notes-today.js";
import { PRESET, writePolicy } from "../access/policy.js";
import type { Context } from "../context.js";
import { appRouter } from "../routers/index.js";

const TODAY = { time: false as const, start: "2027-01-15" };

async function world() {
	const t = await setup();
	const id = await t.make("todo");
	const schema = await t.schemaOf(id);
	const column = schema.roles.due?.column as string;
	const entryId = await t.add(id, "Secretentry", {
		values: { [column]: TODAY },
	});
	const calls = (context: Context = t.context) => {
		const { db } = appRouter.createCaller(context).notes;
		return {
			todos: () => db.todos({}),
			range: () =>
				db.range({ id, column, from: "2027-01-01", to: "2027-01-31" }),
			tick: () => db.tick({ id, entryId, done: true, commandId: cid() }),
			quickAdd: () => db.quickAdd({ id, title: "new", commandId: cid() }),
			fromList: () =>
				db.fromList({
					parentId: null,
					title: "list",
					items: [{ title: "a", done: false }],
					commandId: cid(),
				}),
		};
	};
	const level = (lan: "hidden" | "view") => {
		const policy = structuredClone(PRESET);
		policy.levels.notes.lan = lan;
		writePolicy(t.db, policy, "owner", NOW);
	};
	const untouched = () => [
		t.count("note"),
		t.count("note_entry"),
		t.count("note_database_request"),
	];
	return { t, id, entryId, column, calls, level, untouched };
}

const READS = ["todos", "range"] as const;
const WRITES = ["tick", "quickAdd", "fromList"] as const;

describe("who may not do all", () => {
	test("a view only network reads and changes nothing", async () => {
		const w = await world();
		w.level("view");
		const before = w.untouched();
		for (const name of READS)
			await expect(w.calls()[name]()).resolves.toBeTruthy();
		for (const name of WRITES)
			await expect(w.calls()[name](), name).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		expect(w.untouched()).toEqual(before);
	});

	test("a network that may not open Notes gets nothing", async () => {
		const w = await world();
		w.level("hidden");
		const before = w.untouched();
		for (const name of [...READS, ...WRITES])
			await expect(w.calls()[name](), name).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		expect(w.untouched()).toEqual(before);
	});

	test("the Assistant and an API token find nothing of what entries of the lists are called or hold", async () => {
		const w = await world();
		await w.calls().quickAdd();
		await w.t.dbs.fromList({
			parentId: null,
			title: "Errands",
			items: [{ title: "Listedword", done: false }],
			commandId: cid(),
		});
		await w.t.dbs.quickAdd({
			id: w.id,
			title: "Quickword",
			commandId: cid(),
		});
		for (const marked of [
			{ assistant: { chatId: "chat" } },
			{ apiToken: { id: "t1", name: "script" } },
		]) {
			const { notes } = appRouter.createCaller({
				...w.t.context,
				...marked,
			} as Context);
			for (const query of ["secretentry", "listedword", "quickword"])
				expect(await notes.search({ query }), query).toEqual([]);
		}
		expect(await w.t.found("quickword")).toEqual([w.id]);
	});
});

describe("wrong input", () => {
	test("is refused before anything happens", async () => {
		const w = await world();
		const before = w.untouched();
		const { db } = appRouter.createCaller(w.t.context).notes;
		const tick = { id: w.id, entryId: w.entryId, done: true, commandId: cid() };
		const add = { id: w.id, title: "x", commandId: cid() };
		const range = {
			id: w.id,
			column: w.column,
			from: "2027-01-01",
			to: "2027-01-31",
		};
		const list = {
			parentId: null,
			title: "l",
			items: [{ title: "a", done: false }],
			commandId: cid(),
		};
		const bad: [string, () => Promise<unknown>][] = [
			["todos days 0", () => db.todos({ days: 0 })],
			["todos days 32", () => db.todos({ days: 32 })],
			["tick done", () => db.tick({ ...tick, done: "yes" as never })],
			// A colon would name a remembered quickAdd or fromList.
			["tick command", () => db.tick({ ...tick, commandId: "q:command-1" })],
			["add command", () => db.quickAdd({ ...add, commandId: "f:command-1" })],
			["add title", () => db.quickAdd({ ...add, title: "x".repeat(201) })],
			[
				"add date",
				() => db.quickAdd({ ...add, due: { time: false, start: "nope" } }),
			],
			["range date", () => db.range({ ...range, from: "2027-13-01" })],
			["range search", () => db.range({ ...range, search: "x".repeat(201) })],
			["range limit", () => db.range({ ...range, limit: 0 })],
			["list parent", () => db.fromList({ ...list, parentId: "../etc" })],
			[
				"list proto",
				() =>
					db.fromList({
						...list,
						items: [
							{
								title: "a",
								done: false,
								content: [
									JSON.parse(
										'{"type":"p","__proto__":{"x":1},"children":[{"text":""}]}',
									),
								],
							},
						],
					}),
			],
		];
		for (const [name, call] of bad)
			await expect(call(), name).rejects.toThrow();
		expect(w.untouched()).toEqual(before);
	});
});
