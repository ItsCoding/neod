import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { slateNodesToInsertDelta } from "@slate-yjs/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createNotesEvents } from "./events.js";
import { createMentionIndex } from "./mentions.js";
import { createNotesStore } from "./store.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const UUID = "0b1f7f7e-0000-4000-8000-000000000001";
const mention = (kind: string, ref: string, name: string) => ({
	type: "mention",
	neoInline: true,
	neoVoid: true,
	kind,
	ref,
	children: [{ text: name }],
});
const line = (before: string, ...named: unknown[]) => ({
	type: "p",
	children: [{ text: before }, ...named, { text: "" }],
});

function world() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	let now = 1000;
	const store = createNotesStore(db, { clock: () => ++now });
	const events = createNotesEvents();
	const index = createMentionIndex({ db, store, events, delayMs: 5 });
	cleanup.push(() => index.stop());
	const page = (title: string, parentId: string | null = null) =>
		store.create({ parentId, kind: "page", title }).id;
	const write = (id: string, ...blocks: unknown[]) => {
		const doc = new Y.Doc();
		const state = store.loadDoc(id);
		if (state.snapshot) Y.applyUpdate(doc, state.snapshot);
		for (const u of state.updates) Y.applyUpdate(doc, u.bytes);
		const before = Y.encodeStateVector(doc);
		const content = doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
		doc.transact(() => {
			content.delete(0, content.length);
			content.applyDelta(slateNodesToInsertDelta(blocks as never) as never, {
				sanitize: false,
			});
		});
		store.appendUpdate(id, Y.encodeStateAsUpdate(doc, before));
		events.emit({ kind: "content", ids: [id] });
	};
	return { db, store, events, index, page, write };
}

const titles = (found: { title: string }[]) => found.map((f) => f.title).sort();

describe("the index of what pages name", () => {
	it("follows the content of a page", async () => {
		const { index, store, page, write } = world();
		index.start();
		const folder = store.create({
			parentId: null,
			kind: "folder",
			title: "Home",
		}).id;
		const target = page("Photo server");
		const a = page("Builds", folder);
		write(
			a,
			line("Builds happen on ", mention("machine", UUID, "build-vm")),
			line("see ", mention("page", target, "Photo server")),
		);
		await index.flush();
		expect(index.naming("machine", UUID)).toEqual([
			{
				id: a,
				title: "Builds",
				folder: "Home",
				snippet: "Builds happen on build-vm",
				updatedAt: expect.any(Number),
			},
		]);
		expect(titles(index.naming("page", target))).toEqual(["Builds"]);

		write(a, line("nothing any more"));
		await index.flush();
		expect(index.naming("machine", UUID)).toEqual([]);
		expect(index.naming("page", target)).toEqual([]);
	});

	it("is made again from the content, also for what was written before it", async () => {
		const { db, index, page, write } = world();
		const a = page("Old");
		write(a, line("on ", mention("stack", "s1", "photos")));
		index.start();
		await vi.waitFor(() =>
			expect(titles(index.naming("stack", "s1"))).toEqual(["Old"]),
		);
		db.$client.exec("delete from note_mention; delete from note_mention_page;");
		index.stop();
		index.start();
		await vi.waitFor(() =>
			expect(titles(index.naming("stack", "s1"))).toEqual(["Old"]),
		);
	});

	it("leaves out trashed pages and pages in a trashed folder", async () => {
		const { index, store, page, write } = world();
		index.start();
		const folder = store.create({
			parentId: null,
			kind: "folder",
			title: "Gone",
		}).id;
		const inside = page("Inside", folder);
		const alone = page("Alone");
		for (const id of [inside, alone])
			write(id, line("x ", mention("stack", "s1", "photos")));
		await index.flush();
		expect(index.naming("stack", "s1")).toHaveLength(2);
		store.trash(folder);
		expect(titles(index.naming("stack", "s1"))).toEqual(["Alone"]);
		store.trash(alone);
		expect(index.naming("stack", "s1")).toEqual([]);
		store.restore(folder);
		expect(titles(index.naming("stack", "s1"))).toEqual(["Inside"]);
		// a page that is in the trash is not told what names it
		const target = page("Target");
		write(alone, line("to ", mention("page", target, "Target")));
		store.restore(alone);
		await index.flush();
		store.trash(target);
		expect(index.naming("page", target)).toEqual([]);
	});

	it("counts the cells of a database that name a thing or a page", () => {
		const { db, index, page } = world();
		const table = page("Services");
		const target = page("Photo server");
		db.$client
			.prepare(
				"insert into note_database (note_id, schema, schema_at, updated_at) values (?, ?, 1, 1)",
			)
			.run(
				table,
				JSON.stringify({
					columns: [
						{ id: "cMachine", name: "Machine", type: "thing" },
						{ id: "cPage", name: "Page", type: "page" },
						{ id: "cText", name: "Text", type: "text" },
					],
				}),
			);
		const add = db.$client.prepare(
			"insert into note_entry (database_id, id, title, data, sort, created_at, updated_at, deleted_at, bytes) values (?, ?, ?, ?, 'a', 1, 1, ?, 1)",
		);
		add.run(
			table,
			"e1",
			"Builds",
			JSON.stringify({
				cMachine: { kind: "machine", id: UUID, name: "build-vm" },
				cPage: target,
			}),
			null,
		);
		add.run(table, "e2", "Deleted", JSON.stringify({ cPage: target }), 5);
		add.run(table, "e3", "Words", JSON.stringify({ cText: UUID }), null);
		const row = {
			id: table,
			title: "Services",
			folder: "",
			snippet: "row “Builds”",
			updatedAt: expect.any(Number),
		};
		expect(index.naming("machine", UUID)).toEqual([row]);
		expect(index.naming("page", target)).toEqual([row]);
		expect(index.naming("stack", UUID)).toEqual([]);
	});

	it("does not count a page as naming itself", async () => {
		const { index, page, write } = world();
		index.start();
		const a = page("Self");
		write(a, line("me ", mention("page", a, "Self")));
		await index.flush();
		expect(index.naming("page", a)).toEqual([]);
	});
});

describe("the first reading after a start", () => {
	it("is said to be going on until every page was read", async () => {
		const { index, page, write } = world();
		write(page("A"), line("on ", mention("machine", UUID, "build-vm")));
		index.start();
		expect(index.reading()).toBe(true);
		await index.flush();
		expect(index.reading()).toBe(false);
		write(page("B"), line("on ", mention("machine", UUID, "build-vm")));
		expect(index.reading()).toBe(false);
		await index.flush();
	});
});
