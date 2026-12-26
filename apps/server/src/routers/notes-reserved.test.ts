// Memory's part of Notes is the owner's: an API token finds nothing of it anywhere in Notes, the Assistant reads it and
// changes nothing. Every procedure and route of Notes is named here. A new one fails these tests until it has a rule in
// `notes-reserved.ts` and a call below.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { entry, nid, setup } from "../../test/notes-databases.js";
import type { ToolDef, ToolModule } from "../assistant/registry.js";
import { notesTools } from "../assistant/tools/notes.js";
import type { Context } from "../context.js";
import { setting } from "../db/schema.js";
import { tokenToolCtx } from "../mcp/adapter.js";
import { SECTION_KEY } from "../memory/pages/reserved.js";
import { appendBlocks } from "../memory/pages/test-notes.js";
import { notesBackupAttention } from "../notes/attention.js";
import { appRouter } from "./index.js";
import { NOTES_RULES } from "./notes-reserved.js";

const PROCEDURES = Object.keys(appRouter._def.procedures)
	.filter((path) => path.startsWith("notes.") || path === "home.noteText")
	.sort();

/** A section with a marker in every place a token could read it from. */
async function world() {
	const t = await setup();
	const { db, store } = { db: t.db, store: t.app.store };
	// The test app's Notes has no page versions of its own.
	Object.assign(t.context.services.notes ?? {}, { versions: t.versions });
	const make = (parentId: string | null, title: string, kind = "page") =>
		store.create({ parentId, kind: kind as "page" | "folder", title }).id;
	const outer = make(null, "Outer", "folder");
	const root = make(outer, "Memory", "folder");
	const projects = make(root, "Projects", "folder");
	const topics = make(root, "Topics", "folder");
	const rules = make(root, "Rules for writing");
	db.insert(setting)
		.values({
			key: SECTION_KEY,
			value: { v: 1, root, projects, topics, rules },
			updatedAt: 1,
		})
		.run();
	const page = make(projects, "zzmarker title");
	store.setTags(page, ["zzmarkertag"]);
	appendBlocks(store, page, [
		{ type: "p", children: [{ text: "zzmarker owner words" }] },
	]);
	t.type(page, "zzmarker typed");
	const database = (
		await t.dbs.create({
			parentId: topics,
			title: "zzmarker base",
			template: "empty",
		})
	).id;
	const one = entry("zzmarker entry");
	await t.apply(database, { op: "entry.add", entry: one });
	const { pageId } = await t.databases.openPage(database, one.id, "d");
	const version = (await t.notes.versions.keepNow({
		noteId: page,
		name: "zzmarker version",
	})) as { id: string };
	const plain = make(null, "Own note");
	const ids = [root, projects, topics, rules, page, database, pageId];

	/** As `who` calls. */
	const as = (who: "token" | "assistant") =>
		appRouter.createCaller({
			...t.context,
			...(who === "token"
				? { apiToken: { id: "t1", name: "script" } }
				: { assistant: { chatId: "chat" } }),
		} as Context);

	/** One call of every procedure, aimed at the section. */
	const calls = (
		caller: ReturnType<typeof as>,
	): Record<string, () => Promise<unknown>> => {
		const n = caller.notes;
		const d = n.db;
		const e = { id: database, entryId: one.id };
		return {
			"home.noteText": () => caller.home.noteText({ id: page }),
			"notes.tree": () => n.tree(),
			"notes.search": () => n.search({ query: "zzmarker" }),
			"notes.create": () =>
				n.create({ parentId: topics, kind: "page", title: "New" }),
			"notes.rename": () => n.rename({ id: page, title: "Taken" }),
			"notes.setWidth": () => n.setWidth({ id: page, fullWidth: true }),
			"notes.setTags": () => n.setTags({ id: page, tags: ["x"] }),
			"notes.move": () => n.move({ id: page, parentId: null, index: 0 }),
			"notes.trash": () => n.trash({ id: page }),
			"notes.restore": () => n.restore({ id: page }),
			"notes.deleteForever": () => n.deleteForever({ id: page }),
			"notes.writable": () => n.writable({ id: page }),
			"notes.status": () => n.status(),
			"notes.shares": () => n.shares(),
			"notes.chooseShare": () => n.chooseShare({ share: null }),
			"notes.things.search": () => n.things.search({ query: "zzmarker" }),
			"notes.things.status": () => n.things.status({ refs: [] }),
			"notes.versions.list": () => n.versions.list({ noteId: page }),
			"notes.versions.get": () => n.versions.get({ id: version.id }),
			"notes.versions.count": () => n.versions.count({ noteId: page }),
			"notes.versions.keep": () =>
				n.versions.keep({ id: version.id, name: "Taken" }),
			"notes.versions.unname": () => n.versions.unname({ id: version.id }),
			"notes.versions.keepNow": () =>
				n.versions.keepNow({ noteId: page, name: "Taken" }),
			"notes.versions.restore": () => n.versions.restore({ id: version.id }),
			"notes.versions.settings.get": () => n.versions.settings.get(),
			"notes.versions.settings.set": async () =>
				n.versions.settings.set((await n.versions.settings.get()).settings),
			"notes.db.create": () =>
				d.create({ parentId: topics, title: "New", template: "empty" }),
			"notes.db.get": () => d.get({ id: database }),
			"notes.db.entries": () => d.entries({ id: database, timeZone: "UTC" }),
			"notes.db.entry": () => d.entry(e),
			"notes.db.entryByPage": () => d.entryByPage({ pageId }),
			"notes.db.change": () =>
				d.change({
					id: database,
					commandId: "c-taken",
					commands: [{ op: "entry.add", entry: entry("Taken") }],
				}),
			"notes.db.openPage": () => d.openPage(e),
			"notes.db.planType": () =>
				d.planType({ id: database, columnId: nid(), to: { type: "text" } }),
			"notes.db.watch": async () => {
				for await (const event of await d.watch({ id: database, rev: 0 }))
					return event;
			},
			"notes.db.history.entry": () => d.history.entry(e),
			"notes.db.history.deleted": () => d.history.deleted({ id: database }),
			"notes.db.history.versions": () => d.history.versions({ id: database }),
			"notes.db.history.versionContent": () =>
				d.history.versionContent({ id: database, versionId: nid() }),
			"notes.db.history.keepVersion": () =>
				d.history.keepVersion({ id: database, name: "Taken" }),
			"notes.db.history.restoreVersion": () =>
				d.history.restoreVersion({
					id: database,
					versionId: nid(),
					commandId: "c-restore",
				}),
			"notes.db.range": () =>
				d.range({
					id: database,
					column: nid(),
					from: "2026-12-01",
					to: "2026-12-31",
				}),
			"notes.db.todos": () => d.todos({}),
			"notes.db.todosChanged": async () => {
				for await (const event of await d.todosChanged()) return event;
			},
			"notes.db.reminders": () => d.reminders(),
			"notes.db.setReminderTime": () => d.setReminderTime({ time: "09:00" }),
			"notes.db.quickAdd": () =>
				d.quickAdd({
					id: database,
					title: "A to-do",
					commandId: "c-quick",
				}),
			"notes.db.fromList": () =>
				d.fromList({
					pageId: page,
					blockIds: ["b1"],
					title: "A list",
				} as never),
			"notes.db.discardList": () =>
				d.discardList({ id: database, rev: 1 } as never),
			"notes.db.tick": () =>
				d.tick({
					id: database,
					entryId: e.entryId,
					done: true,
					commandId: "c",
				}),
			"notes.mentions.naming": () =>
				caller.notes.mentions.naming({ kind: "page", ref: page }),
		};
	};

	/** Everything of the section as the database holds it. */
	const state = () => {
		const list = ids.map((id) => `'${id}'`).join(",");
		const rows = (table: string, column: string) =>
			db.$client
				.prepare(
					`select * from ${table} where ${column} in (${list}) order by 1, 2`,
				)
				.all();
		return JSON.stringify([
			rows("note", "id"),
			rows("note", "parent_id"),
			rows("note_tag", "note_id"),
			rows("note_view", "note_id"),
			rows("note_version", "note_id"),
			rows("note_database", "note_id"),
			rows("note_entry", "database_id"),
		]);
	};

	return {
		t,
		as,
		calls,
		state,
		ids,
		outer,
		root,
		rules,
		page,
		plain,
		database,
		version: version.id,
	};
}

test("every procedure of Notes has a rule, and a call here", async () => {
	expect(Object.keys(NOTES_RULES).sort()).toEqual(PROCEDURES);
	const w = await world();
	expect(Object.keys(w.calls(w.as("token"))).sort()).toEqual(PROCEDURES);
});

test("no router of Notes takes a procedure without the gate", () => {
	const dir = import.meta.dirname;
	for (const name of readdirSync(dir)) {
		if (!/^notes.*\.ts$/.test(name) || name.includes(".test.")) continue;
		if (name === "notes-reserved.ts") continue;
		expect(readFileSync(join(dir, name), "utf8"), name).not.toMatch(
			/[:(]\s*(authedProcedure|procedure)\b(?![^\n]*notesProcedure)/,
		);
	}
});

/**
 * Every place outside the Notes folder and these routers that reads notes, and every HTTP route of Notes. A new one fails
 * this: decide what it may see of Memory's section, test that, and add it here.
 */
test("no other reader of notes and no route of Notes is left out", () => {
	const src = join(import.meta.dirname, "..");
	const reads =
		/createNoteContentSource|createNoteTreeReader|services\.notes\b|\bnotes\.store\b|ctx\.caller\.notes\b/;
	const routes = /["'`](?:\/api|\/ws)\/notes/;
	const found: { reads: string[]; routes: string[] } = {
		reads: [],
		routes: [],
	};
	for (const name of readdirSync(src, {
		recursive: true,
		encoding: "utf8",
	})) {
		if (!name.endsWith(".ts") || /\.test\.|test-support/.test(name)) continue;
		const text = readFileSync(join(src, name), "utf8");
		if (routes.test(text)) found.routes.push(name);
		if (!name.startsWith("notes/") && reads.test(text)) found.reads.push(name);
	}
	expect(found.reads.sort()).toEqual([
		// the server's start, which hands the store on
		"app.ts",
		// the Assistant's tools: their calls go through the gate, and `writable` before the live editor
		"assistant/tools/notes.ts",
		// Memory's own pages, and what reads a note for them
		"memory/pages/notes-doc.ts",
		// hands the store to Memory's section, night run and deletion: they write and clean its own pages
		"memory/pages/wiring.ts",
		"routers/home.ts",
		// the gate itself: which page a version is of
		"routers/notes-reserved.ts",
		"routers/notes-versions.ts",
		"routers/notes.ts",
	]);
	expect(found.routes.sort()).toEqual([
		// only the sync socket's place in the request hooks
		"app.ts",
		// the owner's browser only: a session cookie, which no token and no run has
		"notes/attachments-route.ts",
		"notes/sync.ts",
		// a comment
		"routers/notes.ts",
	]);
});

/** What says that something of the section got out. */
const leaks = (w: Awaited<ReturnType<typeof world>>, value: unknown) => {
	const text = JSON.stringify(value ?? null);
	return [/zzmarker/i, ...w.ids].filter((what) =>
		typeof what === "string" ? text.includes(what) : what.test(text),
	);
};

describe("an API token", () => {
	test.each(PROCEDURES)(
		"%s: nothing of Memory, and nothing changed",
		async (path) => {
			const w = await world();
			const before = w.state();
			const call = w.calls(w.as("token"))[path];
			if (!call) throw new Error("no call");
			const answer = await call().then(
				(value) => ({ value }),
				(error: Error) => ({ error: error.message }),
			);
			expect(leaks(w, answer)).toEqual([]);
			expect(w.state()).toBe(before);
			if ("error" in answer)
				expect(answer.error).not.toMatch(/Memory|Rules|section/i);
		},
	);

	test("does its other work as before", async () => {
		const w = await world();
		const n = w.as("token").notes;
		const tree = await n.tree();
		expect(tree.map((node) => node.title).sort()).toEqual([
			"Outer",
			"Own note",
		]);
		await n.rename({ id: w.plain, title: "Renamed" });
		await n.rename({ id: w.outer, title: "Still outer" });
		expect(await n.versions.list({ noteId: w.plain })).toEqual([]);
		const made = await n.create({ parentId: null, kind: "page", title: "New" });
		await n.move({ id: made.id, parentId: w.outer, index: 0 });
		await n.trash({ id: made.id });
	});

	test("cannot reach it through the folder above, and cannot move into it", async () => {
		const w = await world();
		const n = w.as("token").notes;
		const before = w.state();
		await expect(n.trash({ id: w.outer })).rejects.toThrow(
			"cannot be done from here",
		);
		await expect(n.versions.count({ noteId: w.outer })).rejects.toThrow();
		await expect(
			n.move({ id: w.plain, parentId: w.root, index: 0 }),
		).rejects.toThrow("No such note");
		expect(w.state()).toBe(before);
		w.t.app.store.trash(w.outer);
		const trashed = w.state();
		await expect(n.restore({ id: w.outer })).rejects.toThrow(
			"cannot be done from here",
		);
		await expect(n.deleteForever({ id: w.outer })).rejects.toThrow(
			"cannot be done from here",
		);
		expect(w.state()).toBe(trashed);
	});

	test("a session made of a token counts as one too", async () => {
		const w = await world();
		const caller = appRouter.createCaller({
			...w.t.context,
			session: { ...w.t.context.session, tokenId: "t1" },
			services: {
				...w.t.context.services,
				apiTokens: { isActive: () => true },
			},
		} as unknown as Context);
		expect(leaks(w, await caller.notes.tree())).toEqual([]);
	});

	test("its attention list does not name a page of Memory", async () => {
		const w = await world();
		const backup = {
			failingSince: () => 0,
			status: () => ({
				lastOk: null,
				lastError: '"zzmarker title": the file is too large',
				pending: 1,
			}),
		};
		const [item] = notesBackupAttention(backup, 1e12, w.t.db);
		expect(item?.detail).toContain("A Memory page");
		expect(item?.detail).not.toContain("zzmarker");
	});
});

/** The Assistant's Notes tools, on this world's store and live editor. */
function toolsOf(w: Awaited<ReturnType<typeof world>>) {
	const tools = new Map<string, ToolDef<never>>();
	(notesTools as ToolModule)(
		{
			registerTool: (def: ToolDef<never>) => void tools.set(def.name, def),
		} as never,
		{ notes: w.t.context.services.notes },
	);
	return tools;
}

/** What the Assistant may call on the section: it reads. */
const READS = [
	"home.noteText",
	"notes.tree",
	"notes.search",
	"notes.status",
	"notes.shares",
	"notes.things.search",
	"notes.things.status",
	"notes.versions.list",
	"notes.versions.get",
	"notes.versions.count",
	"notes.versions.settings.get",
	"notes.versions.settings.set",
	"notes.db.get",
	"notes.db.entries",
	"notes.db.entry",
	"notes.db.entryByPage",
	"notes.db.planType",
	"notes.db.watch",
	"notes.db.history.entry",
	"notes.db.history.deleted",
	"notes.db.history.versions",
	"notes.db.history.versionContent",
	"notes.db.range",
];

describe("the owner's Assistant", () => {
	test.each(PROCEDURES.filter((path) => !READS.includes(path)))(
		"%s is refused on Memory's pages and the rules",
		async (path) => {
			const w = await world();
			const before = w.state();
			const call = w.calls(w.as("assistant"))[path];
			if (!call) throw new Error("no call");
			// What is shown or done on neod's screens only is refused as such, on whatever note
			await expect(call()).rejects.toThrow(
				NOTES_RULES[path]?.kind === "screen"
					? "cannot be done from here"
					: "Only you change",
			);
			expect(w.state()).toBe(before);
		},
	);

	test("reads them, and changes its owner's other notes as before", async () => {
		const w = await world();
		const n = w.as("assistant").notes;
		expect((await n.tree()).map((node) => node.id)).toContain(w.page);
		expect((await n.search({ query: "zzmarker" })).length).toBeGreaterThan(0);
		expect((await n.versions.get({ id: w.version })).content).toBeTruthy();
		await n.rename({ id: w.plain, title: "Renamed" });
		await n.writable({ id: w.plain });
		await expect(n.writable({ id: w.rules })).rejects.toThrow("Only you");
		await expect(n.trash({ id: w.outer })).rejects.toThrow(
			"cannot be done from here",
		);
	});

	test("its tools: reads a page, adds and replaces nothing", async () => {
		const w = await world();
		const tools = toolsOf(w);
		const ctx = {
			signal: new AbortController().signal,
			caller: w.as("assistant"),
		};
		const run = (name: string, input: unknown) =>
			tools.get(name)?.execute(input as never, ctx as never);
		const read = await run("notes_read", { id: w.page });
		expect(read?.text).toContain("zzmarker owner words");
		const before = w.state();
		const text = () =>
			w.t.db.$client
				.prepare("select plain_text from note where id in (?, ?)")
				.all(w.page, w.rules);
		const had = text();
		for (const [name, input] of [
			["notes_edit", { id: w.page, text: "added" }],
			["notes_edit", { id: w.rules, text: "new rules", mode: "replace" }],
			["notes_edit", { id: w.page, title: "Taken", text: "added" }],
			["notes_delete", { id: w.page }],
			["notes_create", { title: "In it", parentId: w.root, text: "x" }],
		] as const)
			await expect(run(name, input), name).rejects.toThrow();
		expect(text()).toEqual(had);
		expect(w.state()).toBe(before);
	});

	test("a token's tools find nothing of it", async () => {
		const w = await world();
		const tools = toolsOf(w);
		const base = {
			...w.t.context,
			services: {
				...w.t.context.services,
				apiTokens: { get: () => undefined, isActive: () => true },
			},
		} as unknown as Context;
		const ctx = tokenToolCtx(
			base,
			{ id: "t1", name: "script" },
			"call",
			new AbortController().signal,
		);
		const before = w.state();
		for (const [name, input] of [
			["notes_search", { query: "zzmarker" }],
			["notes_read", {}],
			["notes_read", { id: w.page }],
			["notes_read", { id: w.outer }],
			["notes_edit", { id: w.page, text: "added" }],
			["notes_delete", { id: w.page }],
			["notes_delete", { id: w.outer }],
			["notes_create", { title: "In it", parentId: w.root }],
		] as const) {
			const answer = await tools
				.get(name)
				?.execute(input as never, ctx as never)
				.then(
					(result) => result.text,
					(error: Error) => error.message,
				);
			expect(leaks(w, answer), `${name} ${JSON.stringify(input)}`).toEqual([]);
		}
		expect(w.state()).toBe(before);
	});
});

describe("the owner", () => {
	test("sees the whole of it and changes it", async () => {
		const w = await world();
		const n = w.t.notes;
		const tree = await n.tree();
		for (const id of w.ids.filter((id) => id !== w.ids.at(-1)))
			expect(tree.map((node) => node.id)).toContain(id);
		await n.rename({ id: w.page, title: "My page" });
		await n.writable({ id: w.rules });
		await n.setTags({ id: w.rules, tags: ["mine"] });
		expect(
			w.t.db.select().from(setting).where(eq(setting.key, SECTION_KEY)).get(),
		).toBeDefined();
	});

	test.each(["Memory", "Projects", "Topics", "Rules for writing"])(
		"cannot rename, move or trash %s",
		async (title) => {
			const w = await world();
			const n = w.t.notes;
			const node = (await n.tree()).find((one) => one.title === title);
			if (!node) throw new Error(`no ${title}`);
			const before = w.state();
			for (const call of [
				() => n.rename({ id: node.id, title: "Other" }),
				// into another place, and only up or down where it is
				() => n.move({ id: node.id, parentId: null, index: 0 }),
				() => n.move({ id: node.id, parentId: node.parentId, index: 0 }),
				() => n.trash({ id: node.id }),
			])
				await expect(call()).rejects.toThrow(
					"Memory keeps this where it is: it cannot be renamed, moved or put in the trash",
				);
			expect(w.state()).toBe(before);
		},
	);

	test("cannot trash a folder that holds Memory, and may move it", async () => {
		const w = await world();
		const n = w.t.notes;
		const before = w.state();
		await expect(n.trash({ id: w.outer })).rejects.toThrow(
			"This folder holds Memory: move your own notes out of it instead",
		);
		expect(w.state()).toBe(before);
		await n.move({ id: w.outer, parentId: null, index: 0 });
	});

	test("moves, trashes, restores and deletes a page like any note", async () => {
		const w = await world();
		const n = w.t.notes;
		await n.move({ id: w.page, parentId: null, index: 0 });
		await n.trash({ id: w.page });
		await n.restore({ id: w.page });
		await n.trash({ id: w.page });
		await n.deleteForever({ id: w.page });
		expect((await n.tree()).map((node) => node.id)).not.toContain(w.page);
	});
});
