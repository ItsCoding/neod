// The safety net for the notes people already have, on the editor's side: the pages of the frozen fixture
// (`apps/server/test/notes-today.ts`: the stored Yjs bytes of pages written before the notes upgrade) are opened in the
// real live editor. Opening a page must change NOTHING: no update reaches the server and the editor holds the same content.
// The fixture is frozen: when a test here fails, the editor is what has to change.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { act, render, waitFor } from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { createPlateEditor, createPlatePlugin } from "platejs/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { NoteEditor } from "./Editor";
import { NotesEditorKit } from "./plugins";
import { installEditorDom } from "./test-dom";
import { withoutOwnIds } from "./test-ids";
import { FakeNotesServer } from "./test-socket";

const captured: { editor?: PlateEditor } = {};

vi.mock("./plugins", async (original) => {
	const actual = await original<typeof import("./plugins")>();
	const Capture = createPlatePlugin({
		key: "fixtureCapture",
		useHooks: ({ editor }) => {
			captured.editor = editor as unknown as PlateEditor;
		},
	});
	return { NotesEditorKit: [...actual.NotesEditorKit, Capture] };
});

type Stored = { base64: string };
type Node = { type?: string; children?: Node[]; [key: string]: unknown };
const fixture = JSON.parse(
	readFileSync(
		resolve(
			import.meta.dirname,
			"../../../../../server/test/fixtures/notes-today.json",
		),
		"utf8",
	),
) as {
	tables: {
		note_snapshot: { note_id: string; bytes: Stored; up_to_seq: number }[];
		note_update: { note_id: string; seq: number; bytes: Stored }[];
	};
	pages: Record<string, { id: string; content: Node[] }>;
};

/** Puts the stored bytes of a page into a document, as the server does when it opens the page. */
function load(doc: Y.Doc, id: string) {
	const snapshot = fixture.tables.note_snapshot.find((s) => s.note_id === id);
	const updates = fixture.tables.note_update
		.filter((u) => u.note_id === id && u.seq > (snapshot?.up_to_seq ?? 0))
		.sort((a, b) => a.seq - b.seq);
	for (const { bytes } of [...(snapshot ? [snapshot] : []), ...updates])
		Y.applyUpdate(doc, Buffer.from(bytes.base64, "base64"));
}

const json = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * The content as it can be stored. Slate keeps an empty text beside an inline element (a link, the slash input) in memory;
 * Yjs has no way to hold an empty text, so the stored page does not have it and it is not a change of the page.
 */
const asStored = (nodes: Node[]): Node[] =>
	nodes.map((node) => {
		const children = node.children;
		if (!children) return node;
		const kept =
			children.length > 1
				? children.filter((child) => child.text !== "")
				: children;
		return { ...node, children: asStored(kept) };
	});

/**
 * Opens a page the server holds in the live editor, lets it settle, and says what the editor sent and shows. `prepare`
 * fills the server's document first.
 */
async function open(prepare: (doc: Y.Doc) => void) {
	const server = new FakeNotesServer();
	prepare(server.doc);
	const vector = Y.encodeStateVector(server.doc);
	const sent: Uint8Array[] = [];
	server.doc.on("update", (update: Uint8Array) => sent.push(update));
	captured.editor = undefined;
	const view = render(
		<NoteEditor createSocket={server.createSocket} noteId="fixturenote1" />,
	);
	await waitFor(() => expect(captured.editor?.children.length).toBeTruthy());
	// effects of the blocks, timers of the editor
	await act(() => new Promise((done) => setTimeout(done, 100)));
	const result = {
		updates: sent.length,
		sameState:
			Buffer.from(Y.encodeStateVector(server.doc)).toString("hex") ===
			Buffer.from(vector).toString("hex"),
		children: asStored(
			json((captured as { editor?: PlateEditor }).editor?.children) as Node[],
		),
	};
	view.unmount();
	return result;
}

/** Every element type and every mark in the content. */
function kindsOf(nodes: Node[], found = new Set<string>()): Set<string> {
	for (const node of nodes) {
		if (typeof node.type === "string") found.add(node.type);
		else for (const key of Object.keys(node)) found.add(key);
		if (node.children) kindsOf(node.children, found);
	}
	return found;
}

/** Highlighting of code and the marks of the search are worked out on screen; they are never stored. */
const NEVER_STORED = ["code_syntax", "find"];

beforeEach(() => installEditorDom());

describe("pages written before the upgrade, in the editor", () => {
	it("has every element and mark of the editor kit on its page of every block", () => {
		const editor = createPlateEditor({ plugins: NotesEditorKit });
		const kit = editor.meta.pluginList
			.filter((plugin) => plugin.node.isElement || plugin.node.isLeaf)
			.map((plugin) => plugin.node.type)
			.filter((type) => !NEVER_STORED.includes(type));
		expect(kit.length).toBeGreaterThan(20);
		const used = kindsOf(fixture.pages.blocks?.content ?? []);
		// Elements of the upgrade itself cannot be on a page written before it.
		const newer = [
			"database",
			"equation",
			"inline_equation",
			"tabs",
			"tab",
			"tab_title",
			"mention",
			"thing_card",
			"mention_input",
			"date",
			"memory_paragraph",
			"toc",
			"textColor",
			"textBg",
		];
		expect(
			kit.filter((type) => !used.has(type) && !newer.includes(type)),
		).toEqual([]);
		// what the kit does with attributes on a block, not with a type of its own
		const all = JSON.stringify(fixture.pages.blocks?.content);
		for (const attribute of [
			'"indent"',
			'"listStyleType":"disc"',
			'"listStyleType":"decimal"',
			'"listStyleType":"todo"',
			'"listStart"',
			'"checked":true',
			'"caption"',
			'"colSizes"',
			'"colSpan"',
			'"background"',
			'"lang"',
		])
			expect(all).toContain(attribute);
	});

	it.each(Object.keys(fixture.pages))(
		"opens the stored page %s without sending anything",
		async (name) => {
			const page = fixture.pages[name] as { id: string; content: Node[] };
			const seen = await open((doc) => load(doc, page.id));
			expect(seen.updates).toBe(0);
			expect(seen.sameState).toBe(true);
			expect(withoutOwnIds(seen.children, page.content)).toEqual(page.content);
		},
	);

	// One block at a time (with the empty paragraph the editor keeps at the end), so that a failure names the block. A list
	// item keeps the items before it: its number is worked out from them.
	it.each(
		Object.entries(fixture.pages).flatMap(([name, page]) =>
			page.content
				.slice(0, -1)
				.map((block, index) => [name, index, block.type ?? "", page] as const),
		),
	)(
		"opens %s block %i (%s) alone without sending anything",
		async (...args) => {
			const [, index, , page] = args;
			let first = index;
			while (
				page.content[first]?.listStyleType &&
				page.content[first - 1]?.listStyleType
			)
				first -= 1;
			const seen = await open((doc) => {
				load(doc, page.id);
				const content = doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
				content.delete(index + 1, content.length - index - 2);
				content.delete(0, first);
			});
			expect(seen.updates).toBe(0);
			expect(seen.sameState).toBe(true);
			const expected = [
				...page.content.slice(first, index + 1),
				page.content.at(-1) as Node,
			];
			expect(withoutOwnIds(seen.children, expected)).toEqual(expected);
		},
	);

	// A KNOWN CHANGE ON OPENING, as neod is today: the editor keeps an empty paragraph after the last block (Plate's
	// TrailingBlockPlugin), so a page whose stored content ends with something else gets one, and that is synced. Pages the
	// editor wrote end with a paragraph already.
	it("EXPECTED CHANGE: adds an empty paragraph to a page that does not end with one", async () => {
		const page = fixture.pages.blocks as { id: string; content: Node[] };
		const seen = await open((doc) => {
			load(doc, page.id);
			// only the first heading
			const content = doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
			content.delete(1, content.length - 1);
		});
		const expected = [
			page.content[0] as Node,
			{ type: "p", children: [{ text: "" }] },
		];
		expect(withoutOwnIds(seen.children, expected)).toEqual(expected);
		expect(seen.updates).toBeGreaterThan(0);
	});
});
