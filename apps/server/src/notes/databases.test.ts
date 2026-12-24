// Notes databases on the real app, through the router: creating, commands from several devices, limits, reading, a change
// of type, entry pages, trash and delete, files, search and live updates.

import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";

import {
	type DbCommand,
	type DbSchema,
	NOTES_DB_LIMITS,
	NoteNode,
	type NotesDbEvent,
	orderBetween,
	parseDbCommands,
	renumberCommands,
} from "@neo/shared";
import { describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import {
	cid,
	cleanup,
	entry,
	MINUTE,
	nid,
	setup,
} from "../../test/notes-databases.js";
import { NOW } from "../../test/notes-today.js";
import { appOfProcedure, kindOfProcedure } from "../access/map.js";
import type { createNoteDatabases } from "./databases.js";

describe("creating a database", () => {
	test("is a page in the tree with its own columns; nothing of it goes into the audit", async () => {
		const t = await setup();
		const made = await t.dbs.create({
			parentId: null,
			title: "Secret plans",
			template: "board",
		});
		expect(made).toMatchObject({
			kind: "page",
			title: "Secret plans",
			database: true,
		});
		expect(await t.node(made.id)).toMatchObject({ database: true });
		const info = await t.dbs.get({ id: made.id });
		expect(info).toMatchObject({
			id: made.id,
			rev: 0,
			stats: { live: 0, total: 0, bytes: 0 },
			hasText: false,
		});
		expect((info.schema as DbSchema).columns.map((c) => c.name)).toEqual([
			"Status",
			"Area",
			"Due",
		]);
		const rows = t.db.$client
			.prepare("select action, target, detail from audit")
			.all();
		expect(rows).toContainEqual(
			expect.objectContaining({ action: "notes.db.create", target: made.id }),
		);
		await t.apply(made.id, { op: "entry.add", entry: entry("Very private") });
		expect(
			JSON.stringify(t.db.$client.prepare("select * from audit").all()),
		).not.toContain("private");
		expect(t.count("audit", "action = 'notes.db.entry.create'")).toBe(1);
	});

	test("nothing can be made or moved into one, and a page that is none has no database", async () => {
		const t = await setup();
		const id = await t.make();
		await expect(
			t.notes.create({ parentId: id, kind: "page", title: "x" }),
		).rejects.toThrow(/folder/);
		const page = await t.notes.create({
			parentId: null,
			kind: "page",
			title: "x",
		});
		await expect(t.dbs.get({ id: page.id })).rejects.toThrow(/No such/);
		await expect(
			t.notes.move({ id: page.id, parentId: id, index: 0 }),
		).rejects.toThrow();
		expect((await t.node(page.id))?.database).toBeUndefined();
	});
});

describe("commands", () => {
	test("a request sent twice is done once and gets the same answer", async () => {
		const t = await setup();
		const id = await t.make();
		const e = entry("One");
		const request = {
			id,
			commandId: cid(),
			commands: [{ op: "entry.add", entry: e } as DbCommand],
		};
		const first = await t.dbs.change(request);
		const second = await t.dbs.change(request);
		expect(second).toEqual(first);
		expect(t.count("note_entry")).toBe(1);
		expect((await t.dbs.get({ id })).rev).toBe(1);
		// also by a server started anew
		expect(await t.start().dbs.change(request)).toEqual(first);
		expect((await t.dbs.get({ id })).stats.total).toBe(1);
	});

	test("a request that names another revision than the database's is refused, one sent again is not", async () => {
		const t = await setup();
		const id = await t.make();
		const one = await t.add(id, "One");
		const { rev } = await t.dbs.get({ id });
		const request = {
			id,
			commandId: cid(),
			ifRev: rev,
			commands: [
				{ op: "entry.set", entry: one, column: "title", value: "Changed" },
			] as DbCommand[],
		};
		const first = await t.dbs.change(request);
		expect(await t.dbs.change(request)).toEqual(first);
		await expect(
			t.dbs.change({ ...request, commandId: cid() }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/changed meanwhile/),
		});
		expect((await t.dbs.get({ id })).rev).toBe(rev + 1);
	});

	test("all of a request or nothing", async () => {
		const t = await setup();
		const id = await t.make();
		const one = await t.add(id, "One");
		await expect(
			t.apply(
				id,
				{ op: "entry.set", entry: one, column: "title", value: "Changed" },
				{ op: "entry.add", entry: entry("Two") },
				{ op: "entry.set", entry: nid(), column: "title", value: "Nobody" },
			),
		).rejects.toThrow(/not there/);
		expect((await t.read(id, one)).title).toBe("One");
		expect(t.count("note_entry")).toBe(1);
		expect((await t.dbs.get({ id })).rev).toBe(1);
		await expect(
			t.dbs.change({ id, commandId: cid(), commands: [{ op: "drop" }] }),
		).rejects.toThrow();
	});

	test("the server sets the times, and what only an undo may do is refused from a device", async () => {
		const t = await setup();
		const id = await t.make();
		const one = await t.add(id, "One", { createdAt: 5, deletedAt: 6 });
		expect(await t.read(id, one)).toMatchObject({
			createdAt: NOW,
			deletedAt: null,
		});
		await expect(
			t.apply(id, { op: "entry.add", entry: entry("x"), asWas: true }),
		).rejects.toThrow();
		await expect(
			t.apply(id, {
				op: "entry.purge",
				entry: one,
				expect: await t.read(id, one),
			}),
		).rejects.toThrow();
		t.app.clock.now += 1000;
		await t.apply(id, { op: "entry.delete", entry: one, at: 5 });
		expect((await t.read(id, one)).deletedAt).toBe(NOW + 1000);
	});

	test("two devices: the same field takes the last, different fields both stay", async () => {
		const t = await setup();
		const id = await t.make();
		const note = await t.column(id, "text");
		const n = await t.column(id, "number");
		const one = await t.add(id, "One");
		await t.apply(id, {
			op: "entry.set",
			entry: one,
			column: note,
			value: "desk",
		});
		await t.apply(id, { op: "entry.set", entry: one, column: n, value: 3 });
		await t.apply(id, {
			op: "entry.set",
			entry: one,
			column: note,
			value: "phone",
		});
		expect((await t.read(id, one)).values).toEqual({ [note]: "phone", [n]: 3 });
	});

	test("a command on a deleted column or entry is refused in plain words", async () => {
		const t = await setup();
		const id = await t.make();
		const note = await t.column(id, "text");
		const one = await t.add(id, "One");
		const set = {
			op: "entry.set",
			entry: one,
			column: note,
			value: "late",
		} as const;
		await t.apply(id, { op: "column.delete", column: note });
		await expect(t.apply(id, set)).rejects.toThrow("This column was deleted.");
		await expect(
			t.apply(id, { op: "column.delete", column: note }),
		).rejects.toThrow("This column was deleted.");
		await t.apply(id, { op: "entry.delete", entry: one, at: 0 });
		await expect(t.apply(id, { ...set, column: "title" })).rejects.toThrow(
			"This entry was deleted.",
		);
	});

	test("undo leaves alone what another device changed since", async () => {
		const t = await setup();
		const id = await t.make();
		const note = await t.column(id, "text");
		const one = await t.add(id, "One");
		const mine = await t.apply(
			id,
			{ op: "entry.set", entry: one, column: note, value: "mine" },
			{ op: "entry.set", entry: one, column: "title", value: "Mine" },
		);
		await t.apply(id, {
			op: "entry.set",
			entry: one,
			column: note,
			value: "theirs",
		});
		const undone = await t.dbs.change({
			id,
			commandId: cid(),
			commands: mine.inverses,
			undo: true,
		});
		expect(undone.skipped).toEqual([
			expect.objectContaining({ code: "changed" }),
		]);
		expect(await t.read(id, one)).toMatchObject({
			title: "One",
			values: { [note]: "theirs" },
		});
	});
});

describe("what is refused", () => {
	test("nothing changes in the trash, and reading still works", async () => {
		const t = await setup();
		const id = await t.make();
		const one = await t.add(id, "One");
		await t.notes.trash({ id });
		await expect(t.add(id, "x")).rejects.toThrow(/trash/);
		expect((await t.list(id)).total).toBe(1);
		expect((await t.read(id, one)).title).toBe("One");
		await t.notes.restore({ id });
		await t.add(id, "Two");
		expect((await t.list(id)).total).toBe(2);
	});

	test("what only an undo may do is refused from a device", async () => {
		const t = await setup();
		const id = await t.make();
		const schema = await t.schemaOf(id);
		await expect(t.apply(id, { op: "schema.restore", schema })).rejects.toThrow(
			/undo/,
		);
		await expect(
			t.apply(id, {
				op: "column.add",
				column: { id: nid(), name: "x", type: "hologram" },
				asWas: true,
			}),
		).rejects.toThrow(/undo/);
	});

	test("the limits hold, and a request over one does nothing", async () => {
		const t = await setup();
		const id = await t.make();
		const columns = Array.from(
			{ length: NOTES_DB_LIMITS.columns + 1 },
			(_, i) =>
				({
					op: "column.add",
					column: { id: nid(), name: `c${i}`, type: "text" },
				}) as const,
		);
		await expect(t.apply(id, ...columns)).rejects.toThrow(/at most 50/);
		expect((await t.schemaOf(id)).columns).toEqual([]);
		expect((await t.dbs.get({ id })).rev).toBe(0);
	});

	test("too many changed entries are not sent back", async () => {
		const t = await setup();
		const id = await t.make();
		const note = await t.column(id, "text");
		const all = Array.from({ length: 600 }, (_, i) =>
			entry(`${i}`, { values: { [note]: `${i}` } }),
		);
		for (let i = 0; i < all.length; i += 1000)
			await t.apply(
				id,
				...all
					.slice(i, i + 1000)
					.map((e) => ({ op: "entry.add", entry: e }) as const),
			);
		const plan = await t.dbs.planType({
			id,
			columnId: note,
			to: { type: "number" },
		});
		const done = await t.apply(id, {
			op: "column.changeType",
			column: note,
			to: plan.to,
		});
		expect(done).toMatchObject({ reload: true, entries: [] });
		expect((await t.read(id, all[7]?.id as string)).values[plan.to.id]).toBe(7);
	});

	test("reading needs view, changing needs change", () => {
		for (const [path, type, kind] of [
			["notes.db.get", "query", "view"],
			["notes.db.entries", "query", "view"],
			["notes.db.entry", "query", "view"],
			["notes.db.planType", "query", "view"],
			["notes.db.entryByPage", "query", "view"],
			["notes.db.change", "mutation", "change"],
			["notes.db.create", "mutation", "change"],
		] as const) {
			expect(
				appOfProcedure(path, undefined, { targetOf: () => undefined }),
			).toBe("notes");
			expect(kindOfProcedure(path, type), path).toBe(kind);
		}
	});
});

describe("a redo of a change of type", () => {
	test("is not refused for the number of entries it leaves empty", () => {
		const leaveEmpty = Array.from(
			{ length: 45_000 },
			(_, i) => `e${String(i).padStart(11, "0")}`,
		);
		const parsed = parseDbCommands([
			{
				op: "column.changeType",
				column: "c00000000001",
				to: { id: "c00000000002", name: "X", type: "text" },
				leaveEmpty,
			},
		]);
		expect(parsed.ok).toBe(true);
	});
});

describe("the own order", () => {
	test("gives new keys in the same change when one got too long, and undo stays right", async () => {
		const t = await setup();
		const id = await t.make();
		await t.add(id, "One", { sort: "a1" });
		const two = await t.add(id, "Two", { sort: "a2" });
		const three = await t.add(id, "Three", { sort: "a3" });
		await t.apply(id, { op: "entry.delete", entry: two, at: 0 });
		const titles = async () =>
			(await t.list(id)).entries.map((e) => (e as { title: string }).title);
		const keys = () =>
			t.db.$client
				.prepare("select length(sort) from note_entry")
				.pluck()
				.all() as number[];
		const { rev } = await t.dbs.get({ id });
		const moved = await t.apply(id, {
			op: "entry.move",
			entry: three,
			sort: `a1${"0".repeat(120)}1`,
		});
		expect(moved.rev).toBe(rev + 1);
		expect(Math.max(...keys())).toBeLessThanOrEqual(100);
		expect(await titles()).toEqual(["One", "Three"]);
		expect(moved.entries.map((e) => (e as { id: string }).id)).toContain(three);
		// the deleted one keeps its place
		await t.apply(id, { op: "entry.restore", entry: two });
		expect(await titles()).toEqual(["One", "Three", "Two"]);
		const undone = await t.dbs.change({
			id,
			commandId: cid(),
			commands: moved.inverses,
			undo: true,
		});
		expect(undone.skipped).toEqual([]);
		expect(await titles()).toEqual(["One", "Two", "Three"]);
		const redone = await t.dbs.change({
			id,
			commandId: cid(),
			commands: undone.inverses,
			undo: true,
		});
		expect(redone.skipped).toEqual([]);
		expect(await titles()).toEqual(["One", "Three", "Two"]);
	});
});

describe("text in a database's own page", () => {
	test("is said to be there", async () => {
		const t = await setup();
		const id = await t.make();
		expect((await t.dbs.get({ id })).hasText).toBe(false);
		t.type(id, "");
		expect((await t.dbs.get({ id })).hasText).toBe(false);
		t.type(id, "written by an older neod");
		expect((await t.dbs.get({ id })).hasText).toBe(true);
	});
});

describe("reading", () => {
	test("pages of 100 with filter, sort, search and sums, and the next page goes on", async () => {
		const t = await setup();
		const id = await t.make();
		const n = await t.column(id, "number");
		const view = (await t.schemaOf(id)).views[0]?.id as string;
		await t.apply(id, {
			op: "view.change",
			view,
			patch: { sums: { [n]: "sum" }, sorts: [{ column: n, dir: "desc" }] },
		});
		const added = Array.from({ length: 250 }, (_, i) =>
			entry(`Job ${i}`, { values: { [n]: i } }),
		);
		await t.apply(
			id,
			...added.map((e) => ({ op: "entry.add", entry: e }) as const),
		);
		const first = await t.list(id, { view });
		expect(first.total).toBe(250);
		expect(first.entries).toHaveLength(100);
		expect(first.entries[0]?.title).toBe("Job 249");
		expect(first.sums).toEqual({ [n]: (249 * 250) / 2 });
		const second = await t.list(id, { view, cursor: first.next });
		expect(second.entries[0]?.title).toBe("Job 149");
		// an entry that goes between two pages moves nothing over the edge unseen
		await t.apply(id, {
			op: "entry.delete",
			entry: first.entries[0]?.id as string,
			at: 0,
		});
		const again = await t.list(id, { view, cursor: first.next });
		expect(again.entries[0]?.title).toBe("Job 149");
		const last = await t.list(id, { view, cursor: second.next });
		expect(last.entries).toHaveLength(50);
		expect(last.next).toBeNull();
		const filtered = await t.list(id, {
			view,
			filter: {
				match: "all",
				conditions: [{ column: n, op: "lt", value: 3 }],
			},
		});
		expect(filtered.entries.map((e) => e.title)).toEqual([
			"Job 2",
			"Job 1",
			"Job 0",
		]);
		// 17, 117 and 170 to 179, and 217
		expect((await t.list(id, { search: "job 17" })).total).toBe(13);
		await expect(t.list(id, { view: nid() })).rejects.toThrow(/view/);
	});

	test("the next page neither skips nor repeats when an entry at the edge is moved or deleted", async () => {
		const t = await setup();
		const id = await t.make();
		const ids: string[] = [];
		for (let i = 0; i < 9; i++) ids.push(await t.add(id, `E${i}`));
		const titles = async (cursor?: string | null) =>
			(
				await t.list(id, { limit: 4, ...(cursor ? { cursor } : {}) })
			).entries.map((e) => e.title);
		const first = await t.list(id, { limit: 4 });
		// the last one of the page goes to the very end
		await t.apply(id, { op: "entry.move", entry: ids[3] as string, sort: "z" });
		expect(await titles(first.next)).toEqual(["E4", "E5", "E6", "E7"]);
		await t.apply(id, { op: "entry.delete", entry: ids[2] as string, at: 0 });
		expect(await titles(first.next)).toEqual(["E4", "E5", "E6", "E7"]);
		await expect(t.list(id, { cursor: "x" })).rejects.toThrow(/cursor/);
	});

	test("groups say how many each has, and the entries come group by group", async () => {
		const t = await setup();
		const id = await t.make("board");
		const schema = await t.schemaOf(id);
		const view = schema.views[0]?.id as string;
		const status = schema.columns[0]?.id as string;
		const [idea, planned] = schema.columns[0]?.options ?? [];
		await t.add(id, "b", { values: { [status]: planned?.id as string } });
		await t.add(id, "a", { values: { [status]: idea?.id as string } });
		await t.add(id, "c");
		const page = await t.list(id, { view });
		expect(page.total).toBe(3);
		// The template's view is a board: those without a choice stand first.
		expect(page.groups?.map((g) => [g.label, g.count])).toEqual([
			["", 1],
			["Idea", 1],
			["Planned", 1],
			["Doing", 0],
			["Waiting", 0],
			["Done", 0],
		]);
		expect(page.entries.map((e) => e.title)).toEqual(["c", "a", "b"]);
		await t.apply(id, {
			op: "view.change",
			view,
			patch: { hideEmptyGroups: true },
		});
		expect((await t.list(id, { view })).groups).toHaveLength(3);
	});
});

describe("reading a large database into memory", () => {
	test("lets the server do other things, and a change meanwhile is not lost", async () => {
		const t = await setup();
		const id = await t.make();
		for (let i = 0; i < 1500; i += 500)
			await t.apply(
				id,
				...Array.from({ length: 500 }, (_, k) => ({
					op: "entry.add" as const,
					entry: entry(`${i + k}`),
				})),
			);
		const server = t.start();
		let turns = 0;
		let changed = false;
		const turn = () => {
			turns++;
			if (turns === 2) {
				// a change that arrives while the entries are being read
				server.databases.apply(
					{
						id,
						commandId: cid(),
						commands: [{ op: "entry.add", entry: entry("late") }],
					},
					"dev",
				);
				changed = true;
			}
			if (turns < 50) setImmediate(turn);
		};
		setImmediate(turn);
		await server.databases.warm(id);
		expect(turns).toBeGreaterThanOrEqual(2);
		expect(changed).toBe(true);
		expect((await server.dbs.get({ id })).stats.total).toBe(1501);
		expect((await server.dbs.entries({ id, timeZone: "UTC" })).total).toBe(
			1501,
		);
	});
});

describe("a change of type", () => {
	test("is planned with what it loses, done in one step and undone", async () => {
		const t = await setup();
		const id = await t.make();
		const note = await t.column(id, "text");
		const one = await t.add(id, "One", { values: { [note]: "12" } });
		const two = await t.add(id, "Two", { values: { [note]: "soon" } });
		const plan = await t.dbs.planType({
			id,
			columnId: note,
			to: { type: "number" },
		});
		expect(plan).toMatchObject({
			lostCount: 1,
			filled: 2,
			lost: [{ entryId: two, before: "soon", after: "" }],
		});
		const done = await t.apply(id, {
			op: "column.changeType",
			column: note,
			to: plan.to,
		});
		expect((await t.read(id, one)).values[plan.to.id]).toBe(12);
		expect((await t.read(id, two)).values).toEqual({ [note]: "soon" });
		await t.dbs.change({
			id,
			commandId: cid(),
			commands: done.inverses,
			undo: true,
		});
		expect((await t.schemaOf(id)).columns.map((c) => c.id)).toEqual([note]);
		expect((await t.read(id, one)).values).toEqual({ [note]: "12" });
	});
});

describe("entry pages", () => {
	test("are made once, hang below the database and share the title", async () => {
		const t = await setup();
		const id = await t.make();
		const one = await t.add(id, "One");
		const [a, b] = await Promise.all([
			t.dbs.openPage({ id, entryId: one }),
			t.dbs.openPage({ id, entryId: one }),
		]);
		expect(a.pageId).toBe(b.pageId);
		expect((await t.read(id, one)).pageId).toBe(a.pageId);
		expect(await t.node(a.pageId)).toMatchObject({
			kind: "page",
			parentId: id,
			title: "One",
			entryOf: id,
		});
		await t.apply(id, {
			op: "entry.set",
			entry: one,
			column: "title",
			value: "Renamed in the table",
		});
		expect((await t.node(a.pageId))?.title).toBe("Renamed in the table");
		await t.notes.rename({ id: a.pageId, title: "Renamed on the page" });
		expect((await t.read(id, one)).title).toBe("Renamed on the page");
		expect((await t.list(id)).entries[0]?.title).toBe("Renamed on the page");
	});

	test("an entry is found by its page, also a deleted one; another page finds nothing", async () => {
		const t = await setup();
		const id = await t.make();
		const one = await t.add(id, "One");
		const { pageId } = await t.dbs.openPage({ id, entryId: one });
		expect(await t.dbs.entryByPage({ pageId })).toEqual({ id, entryId: one });
		expect(await t.dbs.entryByPage({ pageId: id })).toBeNull();
		await t.apply(id, { op: "entry.delete", entry: one, at: NOW });
		expect(await t.dbs.entryByPage({ pageId })).toEqual({ id, entryId: one });
	});

	test("a title is taken over also from a long list of changed notes", async () => {
		const t = await setup();
		const id = await t.make();
		const one = await t.add(id, "One");
		const { pageId } = await t.dbs.openPage({ id, entryId: one });
		t.app.store.rename(pageId, "Renamed");
		const others = Array.from({ length: 1200 }, () => "aaaaaaaaaaaa");
		t.app.events.emit({ kind: "tree", ids: [...others, pageId] });
		expect((await t.dbs.entry({ id, entryId: one })).title).toBe("Renamed");
	});

	test("a title changed by an older neod is taken over at the next start", async () => {
		const t = await setup();
		const id = await t.make();
		const one = await t.add(id, "One");
		const { pageId } = await t.dbs.openPage({ id, entryId: one });
		const { rev } = await t.dbs.get({ id });
		// as an older neod writes it: the page alone
		t.app.store.rename(pageId, "Old neod was here");
		const later = t.start();
		expect((await later.dbs.entry({ id, entryId: one })).title).toBe(
			"Old neod was here",
		);
		expect((await later.dbs.get({ id })).rev).toBeGreaterThan(rev);
	});

	test("go to the trash with their entry and come back with it", async () => {
		const t = await setup();
		const id = await t.make();
		const one = await t.add(id, "One");
		const { pageId } = await t.dbs.openPage({ id, entryId: one });
		const gone = await t.apply(id, { op: "entry.delete", entry: one, at: 0 });
		expect((await t.node(pageId))?.trashedAt).toBe(NOW);
		await expect(t.dbs.openPage({ id, entryId: one })).rejects.toThrow(
			/deleted/,
		);
		await t.dbs.change({
			id,
			commandId: cid(),
			commands: gone.inverses,
			undo: true,
		});
		expect((await t.node(pageId))?.trashedAt).toBeNull();
	});

	test("trashed on its own, moved away or deleted for good, the entry stays", async () => {
		const t = await setup();
		const id = await t.make();
		const one = await t.add(id, "One");
		const { pageId } = await t.dbs.openPage({ id, entryId: one });
		t.type(pageId, "what the page says");

		await t.notes.trash({ id: pageId });
		expect((await t.read(id, one)).deletedAt).toBeNull();
		expect((await t.dbs.openPage({ id, entryId: one })).pageId).toBe(pageId);
		expect((await t.node(pageId))?.trashedAt).toBeNull();

		const folder = await t.notes.create({
			parentId: null,
			kind: "folder",
			title: "F",
		});
		await t.notes.move({ id: pageId, parentId: folder.id, index: 0 });
		expect((await t.node(pageId))?.entryOf).toBeUndefined();
		expect((await t.read(id, one)).pageId).toBe(pageId);
		// its entry is deleted: a page the owner put elsewhere stays where it is
		await t.apply(id, { op: "entry.delete", entry: one, at: 0 });
		expect((await t.node(pageId))?.trashedAt).toBeNull();
		await t.apply(id, { op: "entry.restore", entry: one });

		await t.notes.move({ id: folder.id, parentId: null, index: 0 });
		const { rev } = await t.dbs.get({ id });
		await t.notes.trash({ id: pageId });
		await t.notes.deleteForever({ id: pageId });
		expect((await t.read(id, one)).pageId).toBeNull();
		expect((await t.dbs.get({ id })).rev).toBeGreaterThan(rev);
		const fresh = await t.dbs.openPage({ id, entryId: one });
		expect(fresh.pageId).not.toBe(pageId);
	});

	test("an entry deleted for good takes its page along; undoing an added one only trashes it", async () => {
		const t = await setup();
		const id = await t.make();
		const e = entry("Added");
		const added = await t.apply(id, { op: "entry.add", entry: e });
		const one = await t.add(id, "One");
		const { pageId } = await t.dbs.openPage({ id, entryId: one });
		await t.apply(id, { op: "entry.delete", entry: one, at: 0 });
		const purged = await t.apply(id, { op: "entry.purge", entry: one });
		expect(purged.gone).toEqual([one]);
		expect(await t.node(pageId)).toBeUndefined();
		expect(t.count("note_entry", `id = '${one}'`)).toBe(0);

		const undone = await t.dbs.change({
			id,
			commandId: cid(),
			commands: added.inverses,
			undo: true,
		});
		expect(undone.gone).toEqual([e.id]);
		await t.dbs.change({
			id,
			commandId: cid(),
			commands: undone.inverses,
			undo: true,
		});
		expect((await t.read(id, e.id)).title).toBe("Added");
	});

	test("a page named for a new entry must be a free page of this database", async () => {
		const t = await setup();
		const id = await t.make();
		const one = await t.add(id, "One");
		const { pageId } = await t.dbs.openPage({ id, entryId: one });
		const other = await t.notes.create({
			parentId: null,
			kind: "page",
			title: "Mine",
		});
		for (const taken of [pageId, other.id, nid()])
			await expect(
				t.apply(id, { op: "entry.add", entry: entry("x", { pageId: taken }) }),
			).rejects.toThrow();
		expect(t.count("note_entry")).toBe(1);
	});
});

describe("trash and delete", () => {
	test("in the trash nothing can be changed; restoring brings the entry pages back", async () => {
		const t = await setup();
		const id = await t.make();
		const one = await t.add(id, "One");
		const two = await t.add(id, "Two");
		const { pageId } = await t.dbs.openPage({ id, entryId: one });
		const gone = await t.dbs.openPage({ id, entryId: two });
		await t.apply(id, { op: "entry.delete", entry: two, at: 0 });
		t.app.clock.now += 1000;
		await t.notes.trash({ id });
		await expect(t.add(id, "x")).rejects.toThrow(/trash/);
		await expect(t.dbs.openPage({ id, entryId: one })).rejects.toThrow(/trash/);
		expect((await t.list(id)).total).toBe(1);
		expect((await t.node(pageId))?.trashedAt).not.toBeNull();
		await t.notes.restore({ id });
		expect((await t.node(pageId))?.trashedAt).toBeNull();
		// the deleted entry's page stays in the trash
		expect((await t.node(gone.pageId))?.trashedAt).not.toBeNull();
	});

	test("deleting the database, or its folder, for good takes entries, pages and history", async () => {
		const t = await setup();
		const folder = await t.notes.create({
			parentId: null,
			kind: "folder",
			title: "F",
		});
		for (const parent of [null, folder.id]) {
			const id = await t.make("empty", parent);
			const note = await t.column(id, "text");
			const one = await t.add(id, "One", { values: { [note]: "x" } });
			await t.dbs.openPage({ id, entryId: one });
			await t.apply(id, { op: "column.delete", column: note });
			const root = parent ?? id;
			await t.notes.trash({ id: root });
			await t.notes.deleteForever({ id: root });
			await expect(t.dbs.get({ id })).rejects.toThrow(/No such/);
		}
		expect(await t.notes.tree()).toEqual([]);
		for (const table of [
			"note_database",
			"note_entry",
			"note_database_request",
		])
			expect(t.count(table), table).toBe(0);
	});
});

describe("files", () => {
	const PNG = Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		Buffer.alloc(64),
	]);

	test("delete for good says when an entry's page stays, and that page comes back at the top level", async () => {
		const t = await setup();
		const id = await t.make();
		const one = await t.add(id, "One");
		const two = await t.add(id, "Two");
		const { pageId } = await t.dbs.openPage({ id, entryId: one });
		const other = await t.dbs.openPage({ id, entryId: two });
		await t.attachments.store({
			noteId: pageId,
			name: "a.png",
			size: PNG.length,
			stream: Readable.from([PNG]),
		});
		await t.apply(id, { op: "entry.delete", entry: one, at: 0 });
		await t.apply(id, { op: "entry.delete", entry: two, at: 0 });
		// an entry that is still there keeps its page under the database
		await t.notes.restore({ id: other.pageId });
		expect((await t.node(other.pageId))?.parentId).toBe(id);
		t.storage.up = false;
		const done = await t.apply(id, { op: "entry.purge", entry: one });
		expect(done.pagesKept).toBe(1);
		expect((await t.node(pageId))?.trashedAt).not.toBeNull();
		expect(
			(await t.apply(id, { op: "entry.purge", entry: two })).pagesKept,
		).toBeUndefined();
		await t.notes.restore({ id: pageId });
		expect(await t.node(pageId)).toMatchObject({
			parentId: null,
			trashedAt: null,
		});
		expect((await t.node(pageId))?.entryOf).toBeUndefined();
	});

	test("a file that an entry uses, also a deleted one, goes to the database when its page is deleted", async () => {
		const t = await setup();
		const id = await t.make();
		const files = await t.column(id, "file");
		const page = await t.notes.create({
			parentId: null,
			kind: "page",
			title: "P",
		});
		const store = () =>
			t.attachments.store({
				noteId: page.id,
				name: "a.png",
				size: PNG.length,
				stream: Readable.from([PNG]),
			});
		const live = await store();
		const dead = await store();
		const unused = await store();
		const ref = (fileId: string) => [{ fileId, name: "a.png" }];
		await t.add(id, "live", { values: { [files]: ref(live.fileId) } });
		const gone = await t.add(id, "gone", {
			values: { [files]: ref(dead.fileId) },
		});
		await t.apply(id, { op: "entry.delete", entry: gone, at: 0 });
		// also in a column that was deleted since
		await t.apply(id, { op: "column.delete", column: files });
		await t.notes.trash({ id: page.id });
		await t.notes.deleteForever({ id: page.id });
		const ownerOf = (fileId: string) =>
			t.db.$client
				.prepare("select note_id from note_file where id = ?")
				.pluck()
				.get(fileId);
		expect(ownerOf(live.fileId)).toBe(id);
		expect(ownerOf(dead.fileId)).toBe(id);
		expect(ownerOf(unused.fileId)).toBeUndefined();
		await t.notes.trash({ id });
		await t.notes.deleteForever({ id });
		expect(t.count("note_file")).toBe(0);
	});
});

describe("search", () => {
	test("finds the database by what its entries say, and an entry's page itself", async () => {
		const t = await setup();
		const id = await t.make("board");
		const schema = await t.schemaOf(id);
		const status = schema.columns[0]?.id as string;
		const doing = schema.columns[0]?.options?.[2];
		const one = await t.add(id, "Repair the gutter", {
			values: { [status]: doing?.id as string },
		});
		expect(await t.found("gutter")).toEqual([id]);
		expect(await t.found("gutter doing")).toEqual([id]);
		await t.apply(id, {
			op: "option.change",
			column: status,
			option: { ...(doing as object), name: "Underway" } as never,
		});
		expect(await t.found("underway")).toEqual([id]);
		expect(await t.found("doing")).toEqual([]);
		const { pageId } = await t.dbs.openPage({ id, entryId: one });
		expect((await t.found("gutter")).sort()).toEqual([id, pageId].sort());
		await t.apply(id, { op: "entry.delete", entry: one, at: 0 });
		expect(await t.found("gutter")).toEqual([]);
	});

	test("text written into the database's own page is said to be there and kept", async () => {
		const t = await setup();
		const id = await t.make();
		expect((await t.dbs.get({ id })).hasText).toBe(false);
		t.type(id, "written by an older neod");
		expect((await t.dbs.get({ id })).hasText).toBe(true);
		await t.add(id, "Entry words");
		await t.add(id, "Größe der Tür");
		expect(await t.found("größe tür")).toEqual([id]);
		expect(await t.found("older")).toEqual([id]);
		expect(await t.found("words")).toEqual([id]);
	});
});

describe("live", () => {
	const listen = (
		databases: ReturnType<typeof createNoteDatabases>,
		id: string,
		rev: number,
	) => {
		const got: NotesDbEvent[] = [];
		const watch = databases.watch(id, rev, (event) => got.push(event));
		cleanup.push(watch.stop);
		got.unshift(...watch.missed);
		return got;
	};

	test("says to read anew when the database's own page gets text or loses it, once each", async () => {
		const t = await setup();
		const id = await t.make();
		const got = listen(t.databases, id, 0);
		t.type(id, "written by an older neod");
		await vi.waitFor(() => expect(got).toEqual([{ reset: true }]));
		t.type(id, "and more");
		t.live.edit(id, { name: "A", color: "#000000" }, (content) => {
			content.delete(0, content.length);
		});
		await vi.waitFor(() =>
			expect(got).toEqual([{ reset: true }, { reset: true }]),
		);
	});

	test("tells every change, also the ones missed while away", async () => {
		const t = await setup();
		const id = await t.make();
		const got = listen(t.databases, id, 0);
		const one = await t.add(id, "One");
		expect(got).toEqual([
			expect.objectContaining({
				rev: 1,
				entries: [expect.objectContaining({ id: one })],
				gone: [],
			}),
		]);
		await t.add(id, "Two");
		expect(listen(t.databases, id, 1)).toEqual([
			expect.objectContaining({ rev: 2 }),
		]);
		expect(listen(t.databases, id, 2)).toEqual([]);
		// a database put back from a backup
		expect(listen(t.databases, id, 9)).toEqual([{ reset: true }]);
		await t.column(id, "text");
		expect(got.at(-1)).toMatchObject({ rev: 3, schema: expect.anything() });
	});

	test("after a restart, or when it went to the trash, a device is told to read anew", async () => {
		const t = await setup();
		const id = await t.make();
		await t.add(id, "One");
		// the server stopped between the change and telling the others
		const later = t.start();
		expect(listen(later.databases, id, 0)).toEqual([{ reset: true }]);
		const got = listen(t.databases, id, 1);
		await t.notes.trash({ id });
		expect(got).toEqual([{ reset: true }]);
	});
});

describe("an older neod", () => {
	test("sees the database as an empty page and no entry in its tree", async () => {
		const t = await setup();
		const id = await t.make();
		const one = await t.add(id, "One");
		await t.dbs.openPage({ id, entryId: one });
		const old = NoteNode.omit({ database: true, entryOf: true });
		const nodes = (await t.notes.tree()).map((n) => old.parse(n));
		// its tree shows what hangs below folders
		const folders = new Set(
			nodes.filter((n) => n.kind === "folder").map((n) => n.id),
		);
		expect(
			nodes
				.filter((n) => n.parentId === null || folders.has(n.parentId))
				.map((n) => [n.id, n.kind]),
		).toEqual([[id, "page"]]);
	});
});

describe("more about entry pages and files", () => {
	const PNG = Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		Buffer.alloc(64),
	]);
	const upload = (t: Awaited<ReturnType<typeof setup>>, noteId: string) =>
		t.attachments.store({
			noteId,
			name: "a.png",
			size: PNG.length,
			stream: Readable.from([PNG]),
		});

	test("an entry deleted for good takes the files of its page along", async () => {
		const t = await setup();
		const id = await t.make();
		const one = await t.add(id, "One");
		const { pageId } = await t.dbs.openPage({ id, entryId: one });
		await upload(t, pageId);
		await t.apply(id, { op: "entry.delete", entry: one, at: 0 });
		await t.apply(id, { op: "entry.purge", entry: one });
		expect(await t.node(pageId)).toBeUndefined();
		expect(t.count("note_file")).toBe(0);
	});

	test("with the storage away the entry goes and its page stays in the trash", async () => {
		const t = await setup();
		const id = await t.make();
		const one = await t.add(id, "One");
		const { pageId } = await t.dbs.openPage({ id, entryId: one });
		await upload(t, pageId);
		await t.apply(id, { op: "entry.delete", entry: one, at: 0 });
		t.storage.up = false;
		const done = await t.apply(id, { op: "entry.purge", entry: one });
		expect(done.gone).toEqual([one]);
		expect((await t.node(pageId))?.trashedAt).not.toBeNull();
		expect((await t.node(pageId))?.entryOf).toBeUndefined();
		expect(t.count("note_file")).toBe(1);
	});

	test("the undo of a restore puts the page back into the trash", async () => {
		const t = await setup();
		const id = await t.make();
		const one = await t.add(id, "One");
		const { pageId } = await t.dbs.openPage({ id, entryId: one });
		await t.apply(id, { op: "entry.delete", entry: one, at: 0 });
		t.app.clock.now += 1000;
		const back = await t.apply(id, { op: "entry.restore", entry: one });
		expect((await t.node(pageId))?.trashedAt).toBeNull();
		await t.dbs.change({
			id,
			commandId: cid(),
			commands: back.inverses,
			undo: true,
		});
		expect((await t.node(pageId))?.trashedAt).not.toBeNull();
	});
});

describe("remembered answers and the audit", () => {
	test("opening an entry's page names the database, as every line of it does", async () => {
		const t = await setup();
		const id = await t.make();
		const one = await t.add(id, "One");
		await t.dbs.openPage({ id, entryId: one });
		expect(
			t.db.$client
				.prepare("select target from audit where action = 'notes.db.openPage'")
				.pluck()
				.all(),
		).toEqual([id]);
	});

	test("an answer is kept for an hour", async () => {
		const t = await setup();
		const id = await t.make();
		await t.add(id, "One");
		expect(t.count("note_database_request")).toBe(1);
		t.app.clock.now += 61 * MINUTE;
		t.databases.housekeeping();
		expect(t.count("note_database_request")).toBe(0);
	});

	test("an entry deleted for good leaves no value of it behind", async () => {
		const t = await setup();
		const id = await t.make();
		const one = await t.add(id, "Very private words");
		await t.apply(id, { op: "entry.delete", entry: one, at: 0 });
		const request = {
			id,
			commandId: cid(),
			commands: [{ op: "entry.purge", entry: one } as DbCommand],
		};
		const first = await t.dbs.change(request);
		expect(first.inverses).toHaveLength(1);
		const rows = t.db.$client
			.prepare("select result from note_database_request")
			.pluck()
			.all() as Buffer[];
		// the answers before are empty now; the purge's own holds none of it
		expect(rows.map((r) => r.length > 0)).toEqual([false, false, true]);
		expect(gunzipSync(rows[2] as Buffer).toString()).not.toContain("private");
		expect(await t.dbs.change(request)).toEqual({ ...first, inverses: [] });
	});

	test("a request sent again after an entry was deleted for good is still not done twice", async () => {
		const t = await setup();
		const id = await t.make();
		await t.column(id, "text", "a");
		const one = await t.add(id, "One");
		const gone = await t.add(id, "Very private words");
		await t.apply(id, {
			op: "column.add",
			column: { id: nid(), name: "b", type: "text" },
		});
		const add = {
			id,
			commandId: cid(),
			commands: [{ op: "entry.add", entry: entry("Once") } as DbCommand],
		};
		await t.dbs.change(add);
		const move = {
			id,
			commandId: cid(),
			commands: [{ op: "entry.move", entry: one, sort: "z" } as DbCommand],
		};
		await t.dbs.change(move);
		const [version] = await t.dbs.history.versions({ id });
		const restore = {
			id,
			versionId: version?.id as string,
			commandId: cid(),
		};
		const restored = await t.dbs.history.restoreVersion(restore);
		await t.apply(id, { op: "entry.delete", entry: gone, at: 0 });
		await t.apply(id, { op: "entry.purge", entry: gone });
		const { rev, stats } = await t.dbs.get({ id });
		const answer = {
			rev,
			inverses: [],
			skipped: [],
			entries: [],
			gone: [],
			reload: true,
		};
		expect(await t.dbs.change(add)).toEqual(answer);
		expect(await t.dbs.change(move)).toEqual(answer);
		// a restore holds no value of an entry, so its answer stays
		expect(await t.dbs.history.restoreVersion(restore)).toEqual(restored);
		expect(await t.dbs.get({ id })).toMatchObject({ rev, stats });
		for (const result of t.db.$client
			.prepare("select result from note_database_request")
			.pluck()
			.all() as Buffer[])
			if (result.length > 0)
				expect(gunzipSync(result).toString()).not.toContain("private");
	});

	test("values and moving write no line, entries and columns one each", async () => {
		const t = await setup();
		const id = await t.make();
		const note = await t.column(id, "text");
		const one = await t.add(id, "One");
		expect(t.audits()).toEqual([
			"notes.db.create",
			"notes.db.schema",
			"notes.db.entry.create",
		]);
		await t.apply(
			id,
			{ op: "entry.set", entry: one, column: note, value: "x" },
			{ op: "entry.move", entry: one, sort: "z" },
		);
		expect(t.audits()).toHaveLength(3);
		await t.apply(id, { op: "entry.delete", entry: one, at: 0 });
		await t.apply(id, { op: "entry.restore", entry: one });
		await t.apply(id, { op: "entry.delete", entry: one, at: 0 });
		await t.apply(id, { op: "entry.purge", entry: one });
		expect(t.audits().slice(3)).toEqual([
			"notes.db.entry.delete",
			"notes.db.entry.restore",
			"notes.db.entry.delete",
			"notes.db.entry.purge",
		]);
	});
});

describe("history over real HTTP", () => {
	test("lists, keeps, restores and shows what was deleted", async () => {
		const t = await setup();
		const port = (t.app.app.server.address() as AddressInfo).port;
		const headers = {
			"content-type": "application/json",
			origin: "https://neo.test",
			cookie: t.app.cookie,
			"x-neo-csrf": t.csrf.token(t.session.id),
		};
		const answer = async (res: Response) => {
			expect(res.status).toBe(200);
			return ((await res.json()) as { result: { data: unknown } }).result.data;
		};
		const send = async (path: string, input: unknown) =>
			answer(
				await fetch(`http://127.0.0.1:${port}/trpc/notes.db.${path}`, {
					method: "POST",
					headers,
					body: JSON.stringify(input),
				}),
			);
		const ask = async (path: string, input: unknown) =>
			answer(
				await fetch(
					`http://127.0.0.1:${port}/trpc/notes.db.${path}?input=${encodeURIComponent(JSON.stringify(input))}`,
					{ headers },
				),
			);
		const { id } = (await send("create", {
			parentId: null,
			title: "Jobs",
			template: "empty",
		})) as { id: string };
		const column = { id: nid(), name: "Note", type: "text" };
		const one = entry("One", { values: { [column.id]: "x" } });
		const change = (...commands: DbCommand[]) =>
			send("change", { id, commandId: cid(), commands });
		await change({ op: "column.add", column }, { op: "entry.add", entry: one });
		await change({ op: "column.delete", column: column.id });
		await change({ op: "entry.delete", entry: one.id, at: 0 });
		const [version] = (await ask("history.versions", { id })) as {
			id: string;
		}[];
		const versionId = version?.id as string;
		expect(
			await ask("history.versionContent", { id, versionId }),
		).toMatchObject({ schema: { columns: [column] }, device: "Test browser" });
		expect(
			await send("history.keepVersion", { id, versionId, name: "Before" }),
		).toMatchObject({ name: "Before" });
		expect(await ask("history.entry", { id, entryId: one.id })).toContainEqual(
			expect.objectContaining({ field: "deleted" }),
		);
		expect(await ask("history.deleted", { id })).toMatchObject({
			entries: [{ id: one.id }],
			next: null,
		});
		expect(
			await send("history.restoreVersion", {
				id,
				versionId,
				commandId: cid(),
			}),
		).toMatchObject({ schema: { columns: [column] } });
	});
});

describe("the size of a request", () => {
	test("a change too large for HTTP is refused in plain words", async () => {
		const t = await setup();
		const id = await t.make();
		const note = await t.column(id, "text");
		const port = (t.app.app.server.address() as AddressInfo).port;
		const post = async (count: number) => {
			const commands = Array.from({ length: count }, (_, i) => ({
				op: "entry.add",
				entry: entry(`${i}`, { values: { [note]: "x".repeat(20_000) } }),
			}));
			return fetch(`http://127.0.0.1:${port}/trpc/notes.db.change?batch=1`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin: "https://neo.test",
					cookie: t.app.cookie,
					"x-neo-csrf": t.csrf.token(t.session.id),
				},
				body: JSON.stringify({ 0: { id, commandId: cid(), commands } }),
			});
		};
		const small = await post(50);
		expect(small.status).toBe(200);
		const large = await post(60);
		expect(large.status).toBe(413);
		expect(await large.json()).toMatchObject({
			error: {
				message: expect.stringContaining("too large"),
				data: { code: "PAYLOAD_TOO_LARGE" },
			},
		});
		expect((await t.dbs.get({ id })).stats.live).toBe(50);
		// the same in a batch whose first call is another one
		const batched = await fetch(
			`http://127.0.0.1:${port}/trpc/notes.tree,notes.db.change?batch=1`,
			{
				method: "POST",
				body: "x".repeat(2 * 1024 * 1024),
				headers: {
					origin: "https://neo.test",
					"content-type": "application/json",
				},
			},
		);
		expect(await batched.json()).toMatchObject({
			error: { data: { code: "PAYLOAD_TOO_LARGE" } },
		});
	});
});

describe("watching through the router", () => {
	test("works over a real WebSocket", async () => {
		const t = await setup();
		const id = await t.make();
		const port = (t.app.app.server.address() as AddressInfo).port;
		const socket = new WebSocket(`ws://127.0.0.1:${port}/trpc`, {
			headers: { origin: "https://neo.test", cookie: t.app.cookie },
		});
		cleanup.push(() => socket.terminate());
		const got: { type: string; data?: unknown }[] = [];
		socket.on("message", (raw) => {
			const message = JSON.parse(String(raw));
			if (message.result) got.push(message.result);
		});
		await new Promise((resolve, reject) => {
			socket.once("open", resolve);
			socket.once("error", reject);
		});
		socket.send(
			JSON.stringify({
				id: 1,
				method: "subscription",
				params: { path: "notes.db.watch", input: { id, rev: 0 } },
			}),
		);
		await vi.waitFor(() => expect(got[0]?.type).toBe("started"));
		// the app's own databases, not the test's: a change over HTTP reaches the socket
		const res = await fetch(`http://127.0.0.1:${port}/trpc/notes.db.change`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: "https://neo.test",
				cookie: t.app.cookie,
				"x-neo-csrf": t.csrf.token(t.session.id),
			},
			body: JSON.stringify({
				id,
				commandId: cid(),
				commands: [{ op: "entry.add", entry: entry("Over the wire") }],
			}),
		});
		expect(res.status).toBe(200);
		await vi.waitFor(() => expect(got).toHaveLength(2));
		expect(got[1]?.data).toMatchObject({
			rev: 1,
			device: "Test browser",
			entries: [{ title: "Over the wire" }],
		});
	});

	test("sends each change with the device's name, and ends with the database", async () => {
		const t = await setup();
		const id = await t.make();
		const events = (await t.dbs.watch({ id, rev: 0 }))[Symbol.asyncIterator]();
		const first = events.next();
		await new Promise((resolve) => setImmediate(resolve));
		await t.add(id, "One");
		expect((await first).value).toMatchObject({
			rev: 1,
			device: "Test browser",
		});
		await t.notes.trash({ id });
		expect((await events.next()).value).toEqual({ reset: true });
		await t.notes.deleteForever({ id });
		expect((await events.next()).value).toEqual({ reset: true });
		expect((await events.next()).done).toBe(true);
	});
});

describe("new keys for the own order", () => {
	test("are told to the device that moved and to the others, and older undo steps work with them", async () => {
		const t = await setup();
		const id = await t.make();
		const long = (end: string) => `b${"0".repeat(98)}${end}`;
		await t.add(id, "A", { sort: "a1" });
		const b = await t.add(id, "B", { sort: long("1") });
		await t.add(id, "C", { sort: long("2") });
		const d = await t.add(id, "D", { sort: "d1" });
		const order = async () =>
			(await t.list(id)).entries.map((e) => e.title).join("");
		const sortOf = async (entryId: string) => (await t.read(id, entryId)).sort;
		const events: NotesDbEvent[] = [];
		const { rev } = await t.dbs.get({ id });
		cleanup.push(t.databases.watch(id, rev, (e) => events.push(e)).stop);

		const first = await t.apply(id, {
			op: "entry.move",
			entry: d,
			sort: orderBetween("a1", await sortOf(b)),
		});
		expect(first.renumbered).toBeUndefined();
		expect(await order()).toBe("ADBC");
		// A second move of the same entry, to a key that is too long.
		const second = await t.apply(id, {
			op: "entry.move",
			entry: d,
			sort: orderBetween(await sortOf(b), long("2")),
		});
		expect(await order()).toBe("ABDC");
		const renumbered = second.renumbered as NonNullable<
			typeof second.renumbered
		>;
		expect(renumbered).toBeDefined();
		expect(events.at(-1)).toMatchObject({ renumbered });

		const [older] = renumberCommands([first.inverses], renumbered);
		for (const [commands, expected] of [
			[second.inverses, "ADBC"],
			[older as DbCommand[], "ABCD"],
		] as const) {
			const done = await t.dbs.change({
				id,
				commandId: cid(),
				commands,
				undo: true,
			});
			expect(done.skipped).toEqual([]);
			expect(await order()).toBe(expected);
		}
	});
});

describe("the page of an entry that is gone", () => {
	/** As an older neod leaves it: the entry is gone, its page is under the database. */
	const world = async () => {
		const t = await setup();
		const folder = await t.notes.create({
			parentId: null,
			kind: "folder",
			title: "Work",
		});
		const id = await t.make("empty", folder.id);
		const kept = await t.add(id, "Kept");
		const gone = await t.add(id, "Orphan");
		const { pageId: keptPage } = await t.dbs.openPage({ id, entryId: kept });
		const { pageId } = await t.dbs.openPage({ id, entryId: gone });
		t.type(pageId, "words to keep");
		await t.apply(id, { op: "entry.delete", entry: kept, at: 0 });
		const lose = () =>
			t.db.$client.prepare("delete from note_entry where id = ?").run(gone);
		return { t, folder, id, keptPage, pageId, lose };
	};

	test("is shown beside its database after the next start, with its text", async () => {
		const { t, folder, id, keptPage, pageId, lose } = await world();
		lose();
		t.start();
		expect(await t.node(pageId)).toMatchObject({
			parentId: folder.id,
			title: "Orphan",
			trashedAt: null,
		});
		expect((await t.node(pageId))?.entryOf).toBeUndefined();
		expect(await t.found("words")).toEqual([pageId]);
		// The page of an entry that is there, deleted or not, stays where it is.
		expect((await t.node(keptPage))?.parentId).toBe(id);
	});
});
