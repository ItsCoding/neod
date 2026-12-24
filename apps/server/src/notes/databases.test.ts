// Notes databases on the real app, through the router: creating, commands from several devices, limits, reading and a
// change of type.

import {
	type DbCommand,
	type DbEntry,
	type DbSchema,
	NOTES_DB_LIMITS,
	type NotesDbTemplate,
} from "@neo/shared";
import { slateNodesToInsertDelta } from "@slate-yjs/core";
import { afterEach, describe, expect, test } from "vitest";
import { NOW, type RunningApp, startApp } from "../../test/notes-today.js";
import { appOfProcedure, kindOfProcedure } from "../access/map.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appRouter } from "../routers/index.js";
import { createNoteDatabases } from "./databases.js";
import type { NotesLive } from "./events.js";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

let counter = 0;
/** A fresh id of the shape of entries, columns and options. */
const nid = () => `t${String(++counter).padStart(11, "0")}`;
const cid = () => `command-${++counter}`;

const entry = (title: string, more: Partial<DbEntry> = {}): DbEntry => ({
	id: nid(),
	title,
	values: {},
	sort: `m${String(counter).padStart(6, "0")}1`,
	createdAt: 0,
	deletedAt: null,
	pageId: null,
	...more,
});

async function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	const app = await startApp(db);
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	const clock = () => app.clock.now;
	const live = (app.app as unknown as { notesLive: NotesLive }).notesLive;
	const csrf = createCsrf(db, NOW);
	const session = app.session as NonNullable<RunningApp["session"]>;

	/** A server's part for databases, as a new start of neod makes it. */
	const start = () => {
		const databases = createNoteDatabases({ db, clock, store: app.store });
		const router = appRouter.createCaller({
			deps: {
				db,
				auth: app.auth,
				clock,
				config: { origins: [], features: ["home", "notes"], version: "1" },
			},
			csrf,
			services: { notes: { ...app.service, live, databases } },
			session,
			ip: "127.0.0.1",
			network: "lan",
			csrfHeader: csrf.token(session.id),
		} as unknown as Context);
		return { databases, notes: router.notes, dbs: router.notes.db };
	};
	const server = start();

	const make = async (
		template: NotesDbTemplate = "empty",
		parentId: string | null = null,
	) => {
		const node = await server.dbs.create({ parentId, title: "Jobs", template });
		return node.id;
	};
	const schemaOf = async (id: string) =>
		(await server.dbs.get({ id })).schema as DbSchema;
	const apply = (id: string, ...commands: DbCommand[]) =>
		server.dbs.change({ id, commandId: cid(), commands });
	const add = async (id: string, title: string, more?: Partial<DbEntry>) => {
		const e = entry(title, more);
		await apply(id, { op: "entry.add", entry: e });
		return e.id;
	};
	const column = async (id: string, type: string, name = type) => {
		const def = {
			id: nid(),
			name,
			type,
			...(type === "choice" || type === "choices" ? { options: [] } : {}),
		};
		await apply(id, { op: "column.add", column: def });
		return def.id;
	};
	const list = (id: string, more: Record<string, unknown> = {}) =>
		server.dbs.entries({ id, timeZone: "UTC", ...more });
	const read = (id: string, entryId: string) =>
		server.dbs.entry({ id, entryId });
	const node = async (id: string) =>
		(await server.notes.tree()).find((n) => n.id === id);
	const count = (table: string, where = "1") =>
		db.$client
			.prepare(`select count(*) from ${table} where ${where}`)
			.pluck()
			.get() as number;
	const type = (pageId: string, text: string) =>
		live.edit(pageId, { name: "A", color: "#000000" }, (content) => {
			content.applyDelta([
				...(content.length ? [{ retain: content.length }] : []),
				...slateNodesToInsertDelta([
					{ type: "p", children: [{ text }] },
				] as never),
			] as never);
		});
	return {
		db,
		app,
		start,
		...server,
		make,
		schemaOf,
		apply,
		add,
		column,
		list,
		read,
		node,
		count,
		type,
	};
}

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
		expect(t.count("audit", "action = 'notes.db.change'")).toBe(1);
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
		expect((await t.list(id, { search: "job 17" })).total).toBe(1);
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
		expect(page.groups?.map((g) => [g.label, g.count])).toEqual([
			["Idea", 1],
			["Planned", 1],
			["Doing", 0],
			["Waiting", 0],
			["Done", 0],
			["", 1],
		]);
		expect(page.entries.map((e) => e.title)).toEqual(["a", "b", "c"]);
		await t.apply(id, {
			op: "view.change",
			view,
			patch: { hideEmptyGroups: true },
		});
		expect((await t.list(id, { view })).groups).toHaveLength(3);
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
