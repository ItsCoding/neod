import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { slateNodesToInsertDelta } from "@slate-yjs/core";
import { afterEach, describe, expect, test } from "vitest";
import * as Y from "yjs";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createNoteContentSource, createNoteTreeReader } from "./readers.js";
import { createNotesStore } from "./store.js";

const T0 = 1_800_000_000_000;

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => void db.$client.close());
	let now = T0;
	const store = createNotesStore(db, { clock: () => ++now });
	return {
		store,
		tree: createNoteTreeReader(store),
		content: createNoteContentSource(store),
	};
}

/** A Yjs update that sets the page text to these Slate nodes, as the editor's binding would. */
function updateFor(nodes: unknown[], doc = new Y.Doc()): Uint8Array {
	const before = Y.encodeStateVector(doc);
	doc
		.get(NOTES_YJS_CONTENT_KEY, Y.XmlText)
		.applyDelta(slateNodesToInsertDelta(nodes as never));
	return Y.encodeStateAsUpdate(doc, before);
}

describe("the tree reader", () => {
	test("gives every note, trashed ones too, with its tags", () => {
		const { store, tree } = setup();
		const folder = store.create({
			parentId: null,
			kind: "folder",
			title: "Work",
		});
		const page = store.create({
			parentId: folder.id,
			kind: "page",
			title: "Plan",
		});
		store.setTags(page.id, ["b", "a"]);
		const nodes = tree.nodes();
		expect(nodes.map((n) => n.title).sort()).toEqual(["Plan", "Work"]);
		expect(tree.get(page.id)).toEqual({
			id: page.id,
			parentId: folder.id,
			kind: "page",
			title: "Plan",
			trashedAt: null,
			tags: ["a", "b"],
			createdAt: expect.any(Number),
			updatedAt: expect.any(Number),
		});
		expect(tree.get("nopenopenope")).toBeNull();
	});

	test("a note below a trashed folder counts as trashed, also one that was trashed on its own earlier", () => {
		const { store, tree } = setup();
		const folder = store.create({
			parentId: null,
			kind: "folder",
			title: "Work",
		});
		const a = store.create({ parentId: folder.id, kind: "page", title: "A" });
		const b = store.create({ parentId: folder.id, kind: "page", title: "B" });
		store.trash(b.id);
		store.trash(folder.id);
		const stamp = (id: string) => tree.get(id)?.trashedAt;
		expect(stamp(folder.id)).not.toBeNull();
		expect(stamp(a.id)).toBe(stamp(folder.id));
		expect(stamp(b.id)).not.toBeNull();
		expect(tree.nodes().every((n) => n.trashedAt !== null)).toBe(true);
		store.restore(folder.id);
		expect(tree.get(a.id)?.trashedAt).toBeNull();
		expect(tree.get(b.id)?.trashedAt).not.toBeNull();
	});

	test("a page left live below a trashed folder is reported as trashed", () => {
		const rows = [
			{
				id: "aaaaaaaaaaaa",
				parentId: null,
				kind: "folder",
				title: "F",
				trashedAt: 5,
				tags: [],
				fullWidth: false,
			},
			{
				id: "bbbbbbbbbbbb",
				parentId: "aaaaaaaaaaaa",
				kind: "page",
				title: "P",
				trashedAt: null,
				tags: [],
				fullWidth: false,
			},
		] as const;
		const tree = createNoteTreeReader({
			tree: () =>
				rows.map((r) => ({
					...r,
					sort: 0,
					createdAt: 0,
					updatedAt: 0,
					tags: [],
				})),
			get: (id) => {
				const r = rows.find((x) => x.id === id);
				return r && { ...r, sort: 0, createdAt: 0, updatedAt: 0, tags: [] };
			},
		});
		expect(tree.get("bbbbbbbbbbbb")?.trashedAt).toBe(5);
		expect(tree.nodes().find((n) => n.id === "bbbbbbbbbbbb")?.trashedAt).toBe(
			5,
		);
	});
});

describe("the content source", () => {
	const nodes = [
		{ type: "h1", children: [{ text: "Title" }] },
		{
			type: "p",
			children: [{ text: "Hello " }, { text: "world", bold: true }],
		},
	];

	test("a page without a document, a folder and an unknown id have no content", async () => {
		const { store, content } = setup();
		const page = store.create({ parentId: null, kind: "page", title: "Empty" });
		const folder = store.create({ parentId: null, kind: "folder", title: "F" });
		expect(await content.slateJson(page.id)).toBeNull();
		expect(await content.slateJson(folder.id)).toBeNull();
		expect(await content.slateJson("nopenopenope")).toBeNull();
	});

	test("the Slate nodes come back from the stored updates", async () => {
		const { store, content } = setup();
		const page = store.create({ parentId: null, kind: "page", title: "P" });
		store.appendUpdate(page.id, updateFor(nodes));
		expect(await content.slateJson(page.id)).toEqual(nodes);
	});

	test("snapshot plus the updates after it", async () => {
		const { store, content } = setup();
		const page = store.create({ parentId: null, kind: "page", title: "P" });
		const doc = new Y.Doc();
		const first = store.appendUpdate(page.id, updateFor([nodes[0]], doc));
		store.saveSnapshot(page.id, Y.encodeStateAsUpdate(doc), first, "title");
		const before = Y.encodeStateVector(doc);
		const text = doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
		text.applyDelta([
			{ retain: text.length },
			...slateNodesToInsertDelta([nodes[1]] as never),
		]);
		store.appendUpdate(page.id, Y.encodeStateAsUpdate(doc, before));
		expect(await content.slateJson(page.id)).toEqual(nodes);
	});

	test("a document that cannot be read rejects instead of answering an empty page", async () => {
		const { store, content } = setup();
		const page = store.create({ parentId: null, kind: "page", title: "P" });
		store.appendUpdate(page.id, Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]));
		await expect(content.slateJson(page.id)).rejects.toThrow();
	});
});
