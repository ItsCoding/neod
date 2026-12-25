import { randomBytes } from "node:crypto";
import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { slateNodesToInsertDelta, yTextToSlateElement } from "@slate-yjs/core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { NOW, type RunningApp, startApp } from "../../../test/notes-today.js";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { memoryProject } from "../../db/schema.js";
import { createNotesStore } from "../../notes/store.js";
import { restoreVersion } from "../../notes/version-restore.js";
import { createNoteVersions } from "../../notes/versions.js";
import { SecretStore } from "../../secrets/store.js";
import { createFacts } from "../facts/store.js";
import { createFactKeys, createPageKeys } from "../keys.js";
import { reference } from "./doc.js";
import { readBlocks } from "./notes-doc.js";
import { createSection } from "./section.js";
import { createPages } from "./store.js";
import { createDocEditor, ownerTook, syncPage } from "./sync.js";
import { appendBlocks } from "./test-notes.js";

// Over the running Notes: the real socket, live editor, versions and restore. Made-up sentences only.

const p = (text: string, more: Record<string, unknown> = {}) => ({
	type: "p",
	...more,
	children: [{ text }],
});

let db: Db;
let running: RunningApp;
beforeEach(async () => {
	db = openDb(":memory:");
	runMigrations(db);
	running = await startApp(db);
});
afterEach(async () => {
	await running.close();
	db.$client.close();
});

function world() {
	const clock = running.clock;
	const now = () => clock.now++;
	const secrets = new SecretStore(db, randomBytes(32), now);
	const facts = createFacts({ db, keys: createFactKeys(secrets), clock: now });
	const pages = createPages({
		db,
		keys: createPageKeys(secrets),
		facts,
		clock: now,
	});
	const { store, events, app } = running;
	const section = createSection({ db, notes: { store, events }, pages });
	const editor = createDocEditor({ store, live: () => app.notesLive });
	const deps = { pages, store, editor };
	db.insert(memoryProject)
		.values({ id: "p1", name: "garden-planner", createdAt: 1 })
		.run();
	const fact = (text: string) => {
		const made = facts.add({
			project: "p1",
			kind: "decision",
			text,
			level: "owner",
			origin: "app",
			source: { type: "none" },
			happenedAt: now(),
		}).fact;
		if (!made) throw new Error("not taken");
		return made;
	};
	const write = (text: string) => {
		const made = fact(`A fact behind "${text}" at ${now()}`);
		section.apply(
			[
				{
					type: "add",
					page: null,
					project: "p1",
					text,
					links: [],
					facts: [made.id],
					level: "owner",
				},
			],
			"run",
		);
		const page = pages.own("p1");
		const id = pages.paragraphs({ project: "p1" }).at(-1)?.id as string;
		return { page: page?.id as string, note: page?.noteId as string, id };
	};
	const versions = createNoteVersions({ db, clock: now });
	const blocks = (note: string) => readBlocks(store, note);
	return { ...deps, deps, facts, section, fact, write, versions, blocks, app };
}

const content = (doc: Y.Doc) => doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
const inDoc = (doc: Y.Doc) =>
	content(doc).length === 0
		? []
		: (yTextToSlateElement(content(doc)).children as unknown[]);
const type = (doc: Y.Doc, block: unknown) => {
	const at = content(doc).length;
	content(doc).applyDelta([
		...(at > 0 ? [{ retain: at }] : []),
		...slateNodesToInsertDelta([block] as never),
	] as never);
};

describe("syncPage", () => {
	test("puts the reference into the open page, and every open device sees it", async () => {
		const w = world();
		const { page, note, id } = w.write("Releases.");
		const device = await running.open(note);
		type(device.doc, p("typed by the owner"));
		await vi.waitFor(() => expect(w.blocks(note)).toHaveLength(1));
		syncPage(w.deps, page);
		await vi.waitFor(() =>
			expect(inDoc(device.doc)).toEqual([
				p("typed by the owner"),
				reference(id),
			]),
		);
		expect(w.pages.wanted(page)[0]?.insertedAt).not.toBeNull();
		// no word of the paragraph is in the note
		expect(JSON.stringify(w.blocks(note))).not.toContain("Releases");
		expect(running.store.search("releases")).toEqual([]);
	});

	test("twice is once, and a stop between insert and remember adds nothing", () => {
		const w = world();
		const { page, note, id } = w.write("Releases.");
		syncPage(w.deps, page);
		w.pages.unmarkInserted([id]);
		syncPage(w.deps, page);
		syncPage(w.deps, page);
		expect(w.blocks(note)).toEqual([reference(id)]);
		expect(w.pages.wanted(page)[0]?.insertedAt).not.toBeNull();
	});

	test("a rewrite leaves the document unchanged", () => {
		const w = world();
		const { page, note, id } = w.write("Releases.");
		syncPage(w.deps, page);
		const before = db.$client.prepare("select * from note_snapshot").all();
		const [was] = w.pages.paragraphs({ page });
		w.pages.apply(
			[
				{
					type: "rewrite",
					paragraph: id,
					version: 1,
					text: "Releases, again.",
					links: [],
					facts: was?.facts ?? [],
					level: "owner",
				},
			],
			"run2",
		);
		syncPage(w.deps, page);
		expect(db.$client.prepare("select * from note_snapshot").all()).toEqual(
			before,
		);
		expect(w.blocks(note)).toEqual([reference(id)]);
	});

	test("neod's changes keep no version, and the last change stays the owner's", async () => {
		const w = world();
		const { page, note } = w.write("First.");
		syncPage(w.deps, page);
		const device = await running.open(note);
		type(device.doc, p("mine"));
		await vi.waitFor(() => expect(w.blocks(note)).toHaveLength(2));
		const versions = () => w.versions.list(note).length;
		const had = versions();
		const last = w.versions.lastEdit(note);
		for (let night = 0; night < 3; night++) {
			running.clock.now += 3_600_000;
			const added = w.write(`Night ${night}.`);
			syncPage(w.deps, page);
			w.pages.apply([{ type: "drop", paragraph: added.id, version: 1 }], "run");
			syncPage(w.deps, page);
		}
		expect(versions()).toBe(had);
		expect(w.versions.lastEdit(note)).toEqual(last);
		// the owner's next change is kept as ever
		running.clock.now += 3_600_000;
		type(device.doc, p("more of mine"));
		await vi.waitFor(() => expect(versions()).toBe(had + 1));
	});

	test("restoring an old version keeps the paragraphs, and brings back no dead one as text", () => {
		const w = world();
		const first = w.write("First.");
		const { page, note } = first;
		syncPage(w.deps, page);
		appendBlocks(running.store, note, [p("before")]);
		const old = w.versions.save({
			noteId: note,
			at: 1,
			device: "",
			reason: "edit",
			json: JSON.stringify(w.blocks(note)),
		});
		appendBlocks(running.store, note, [p("since")]);
		const second = w.write("Second.");
		syncPage(w.deps, page);
		restoreVersion(
			w.versions,
			running.app.notesLive as never,
			old,
			note,
			"dev1",
		);
		expect(w.blocks(note)).toEqual([
			reference(first.id),
			reference(second.id),
			p("before"),
		]);
		syncPage(w.deps, page);
		expect(w.blocks(note)).toHaveLength(3);
		expect(w.pages.wanted(page)).toHaveLength(2);
		expect(ownerTook(w.deps, [page])).toEqual([]);
	});

	test("a page that is gone or in the trash is not written", () => {
		const w = world();
		const { page, note } = w.write("First.");
		running.store.trash(note);
		syncPage(w.deps, page);
		running.store.restore(note);
		expect(w.blocks(note)).toEqual([]);
		running.store.trash(note);
		running.store.deleteForever(note);
		syncPage(w.deps, page);
		expect(w.pages.page(page)?.goneAt).toBeGreaterThan(NOW);
	});

	test("what the owner took over or removed is read from the documents", () => {
		const w = world();
		const first = w.write("First.");
		const second = w.write("Second.");
		const third = w.write("Third.");
		syncPage(w.deps, first.page);
		expect(ownerTook(w.deps, [first.page])).toEqual([]);
		// the owner takes the second over, and removes the third
		const doc = new Y.Doc();
		const state = running.store.loadDoc(first.note);
		if (state.snapshot) Y.applyUpdate(doc, state.snapshot);
		for (const update of state.updates) Y.applyUpdate(doc, update.bytes);
		let made: Uint8Array | undefined;
		doc.on("update", (update: Uint8Array) => {
			made = update;
		});
		content(doc).applyDelta([
			{ retain: 1 },
			{ delete: 2 },
			...slateNodesToInsertDelta([p("my wording", { from: second.id })]),
		] as never);
		running.store.appendUpdate(first.note, made as Uint8Array);
		expect(ownerTook(w.deps, [first.page])).toEqual([second.id, third.id]);
		syncPage(w.deps, first.page);
		expect(w.blocks(first.note)).toEqual([
			reference(first.id),
			p("my wording", { from: second.id }),
		]);
	});

	test("without the live editor, as with Notes off, the store is changed", () => {
		const w = world();
		const { page, note, id } = w.write("First.");
		const offline = createDocEditor({
			store: createNotesStore(db),
			live: () => undefined,
		});
		syncPage({ ...w.deps, editor: offline }, page);
		expect(w.blocks(note)).toEqual([reference(id)]);
	});
});
