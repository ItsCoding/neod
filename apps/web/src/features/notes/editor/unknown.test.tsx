// A later neod adds new elements to pages, and every change of a page is synced to all devices. So an editor that has no
// plugin for an element must leave it as it is: it goes by the marks `neoInline` and `neoVoid`, never by the type.

import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { act, render, waitFor } from "@testing-library/react";
import type { PlateEditor } from "platejs/react";
import { createPlatePlugin } from "platejs/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { NoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";
import { withoutOwnIds } from "./test-ids";
import { FakeNotesServer } from "./test-socket";
import { insertBlock, setBlockType } from "./transforms";

const captured: { editors: PlateEditor[] } = { editors: [] };

vi.mock("./plugins", async (original) => {
	const actual = await original<typeof import("./plugins")>();
	const Capture = createPlatePlugin({
		key: "unknownCapture",
		useHooks: ({ editor }) => {
			const seen = editor as unknown as PlateEditor;
			if (!captured.editors.includes(seen)) captured.editors.push(seen);
		},
	});
	// The block "Database" is left out: for these tests this is a neod from before it, which must keep it like any other.
	const kit = actual.NotesEditorKit.filter(
		(plugin) => plugin.key !== "database",
	);
	return { NotesEditorKit: [...kit, Capture] };
});

type Node = {
	type?: string;
	text?: string;
	children?: Node[];
	[key: string]: unknown;
};

const t = (text: string): Node => ({ text });
const el = (type: string, children: Node[], more: object = {}): Node => ({
	type,
	...more,
	children,
});
const p = (...children: Node[]): Node => el("p", children);

/** An element of a later version inside a line, without text of its own. */
const chip = (id: string): Node =>
	el("later_chip", [t("")], {
		neoInline: true,
		neoVoid: true,
		ref: id,
		data: { list: [1, 2], on: true },
	});
/** A block of a later version without editable text. */
const box = (id: string, more: object = {}): Node =>
	el("later_box", [t("")], { neoVoid: true, ref: id, ...more });
const line = (id: string): Node =>
	p(t(`${id} before `), chip(id), t(` ${id} after`));

const cell = (type: string, ...children: Node[]) => el(type, children);

/** The block "Database" as a later neod stores it. */
const database = (ref: string, more: object = {}): Node =>
	el("database", [t("")], {
		neoVoid: true,
		databaseId: "database0001",
		viewId: "viewaaaaaaaa",
		extra: {
			match: "all",
			conditions: [{ column: "areaaaaaaaaa", op: "is", value: "gardenaaaaaa" }],
		},
		ref,
		...more,
	});

/** Every place an element can sit in. Ends with a paragraph, so the editor adds nothing. */
const PAGE: Node[] = [
	el("h1", [t("Title "), chip("heading"), t("")]),
	line("paragraph"),
	p(chip("alone")),
	p(chip("first"), chip("second")),
	el("blockquote", [line("quote"), box("in-quote")]),
	el("callout", [line("callout"), box("in-callout")]),
	el("callout", [t("direct "), chip("callout-direct"), t("")]),
	el("toggle", [t("toggle "), chip("toggle"), t("")]),
	el("p", [t("inside the toggle "), chip("toggled"), t("")], { indent: 1 }),
	box("in-toggle", { indent: 1 }),
	el("p", [t("item "), chip("list"), t("")], {
		indent: 1,
		listStyleType: "disc",
	}),
	box("in-list", { indent: 1, listStyleType: "disc" }),
	el("column_group", [
		el("column", [line("column"), box("in-column")], { width: "50%" }),
		el("column", [box("only-in-column")], { width: "50%" }),
	]),
	el("table", [
		el("tr", [
			cell("th", line("header")),
			cell("th", box("in-header")),
			cell("th", p(t(""))),
		]),
		el("tr", [
			cell("td", line("cell")),
			cell("td", box("in-cell")),
			cell("td", p(chip("cell-alone"))),
		]),
	]),
	p(
		t("see "),
		el("a", [t("a "), chip("in-link"), t(" link")], {
			url: "https://example.com",
		}),
		t(""),
	),
	el("code_block", [el("code_line", [t("x "), chip("code"), t("")])]),
	// inline with text of its own
	p(t("a "), el("later_span", [t("marked words")], { neoInline: true }), t("")),
	box("top"),
	database("database", { id: "abcdefgh14" }),
	el("column_group", [
		el("column", [database("column-database")], { width: "50%" }),
		el("column", [p(t("x"))], { width: "50%" }),
	]),
	// blocks an editor inserted carry an id
	box("with-id", { id: "abcdefgh12" }),
	el("later_group", [line("id-group")], { id: "abcdefgh13" }),
	// a later version forgot the marks: a block with blocks in it
	el("later_group", [line("group"), box("in-group")], { ref: "a-group" }),
	el("callout", [el("later_group", [line("nested")], { ref: "a-nested" })]),
	el("column_group", [
		el("column", [el("later_group", [line("col-group")])], { width: "50%" }),
		el("column", [p(t("x"))], { width: "50%" }),
	]),
	el("table", [
		el("tr", [cell("td", el("later_group", [line("cell-group")]))]),
	]),
	// ... and a block with text in it
	el("later_text", [t("text of a later block")], { ref: "text" }),
	box("last"),
	p(t("end")),
];

/** As it can be stored: Yjs has no empty text beside an inline element (the editor keeps one in memory). */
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

const json = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

// A page in Yjs as slate-yjs keeps it: an element is a Y.XmlText with its attributes, its children are inserted into it.

type Insert = { insert: string | Y.XmlText; attributes?: object };

/** The children of one element, or of the page, as inserts. */
const delta = (nodes: Node[]): Insert[] =>
	nodes.flatMap((node): Insert[] => {
		const { text, children, ...attributes } = node;
		if (text !== undefined)
			return text === "" ? [] : [{ insert: text, attributes }];
		const element = new Y.XmlText();
		for (const [key, value] of Object.entries(attributes))
			element.setAttribute(key, value as string);
		element.applyDelta(delta(children ?? []), { sanitize: false });
		return [{ insert: element }];
	});

const read = (element: Y.XmlText): Node[] =>
	(
		element.toDelta() as {
			insert: string | Y.XmlText;
			attributes?: object;
		}[]
	).map((op) => {
		if (typeof op.insert === "string")
			return { ...op.attributes, text: op.insert };
		const children = read(op.insert);
		return {
			...op.insert.getAttributes(),
			children: children.length ? children : [{ text: "" }],
		} as Node;
	});

const stored = (doc: Y.Doc): Node[] =>
	asStored(read(doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText)));

const fill = (doc: Y.Doc, nodes: Node[]) =>
	doc
		.get(NOTES_YJS_CONTENT_KEY, Y.XmlText)
		.applyDelta(delta(json(nodes)), { sanitize: false });

const settle = () => act(() => new Promise((done) => setTimeout(done, 100)));

const views: (() => void)[] = [];

/** One device on the page the server holds. */
async function device(server: FakeNotesServer) {
	const before = captured.editors.length;
	const view = render(
		<NoteEditor createSocket={server.createSocket} noteId="fixturenote1" />,
	);
	views.push(view.unmount);
	await waitFor(() =>
		expect(captured.editors[before]?.children.length).toBeTruthy(),
	);
	await settle();
	const editor = captured.editors[before] as PlateEditor;
	return {
		editor,
		container: view.container,
		content: () => asStored(json(editor.children) as Node[]),
	};
}

async function open(nodes: Node[]) {
	const server = new FakeNotesServer();
	fill(server.doc, nodes);
	const sent: Uint8Array[] = [];
	server.doc.on("update", (update: Uint8Array) => sent.push(update));
	return { server, sent, ...(await device(server)) };
}

/** Every element of a later version, with its attributes and children. */
const later = (nodes: Node[], found: Node[] = []): Node[] => {
	for (const node of nodes) {
		if (node.type?.startsWith("later_") || node.type === "database")
			found.push(node);
		if (node.children) later(node.children, found);
	}
	return found;
};

/** The path of the first text that holds `text`. */
function textPath(editor: PlateEditor, text: string): number[] {
	for (const [node, path] of editor.api.nodes<{ text: string }>({
		at: [],
		match: (n) => typeof (n as Node).text === "string",
	}))
		if (node.text.includes(text)) return path;
	throw new Error(`no text ${text}`);
}

/** The path of the element of a later version with this `ref`. */
function refPath(editor: PlateEditor, ref: string): number[] {
	for (const [, path] of editor.api.nodes({
		at: [],
		match: (n) => (n as Node).ref === ref,
		voids: true,
	}))
		return path;
	throw new Error(`no element ${ref}`);
}

beforeEach(() => installEditorDom());
afterEach(() => {
	for (const unmount of views.splice(0)) unmount();
	captured.editors = [];
});

describe("elements of a later version", () => {
	it("opens them in every place without changing or sending anything", async () => {
		const seen = await open(PAGE);
		expect(withoutOwnIds(seen.content(), asStored(PAGE))).toEqual(
			asStored(PAGE),
		);
		expect(seen.sent).toHaveLength(0);
	});

	// a later version forgot the marks on an element among text
	const bare = () => el("later_bare", [t("")], { ref: "bare" });
	it.each<[string, Node[]]>([
		["between text", [p(t("aa "), bare(), t(" bb"))]],
		["before text", [p(bare(), t(" bb"))]],
		["after text", [p(t("aa "), bare())]],
		["after a chip", [p(chip("c"), bare())]],
		["holding text", [p(t("aa "), el("later_bare", [t("word")]), t(" bb"))]],
		[
			"a block of blocks and text",
			[el("later_bare", [p(t("in")), t("loose")])],
		],
	])("leaves an element without marks: %s", async (_name, nodes) => {
		const page = [...nodes, p(t("end"))];
		const seen = await open(page);
		expect(seen.sent).toHaveLength(0);
		expect(stored(seen.server.doc)).toEqual(asStored(page));
		await act(async () => {
			const path = textPath(seen.editor, "end");
			seen.editor.tf.insertText("typed ", { at: { path, offset: 0 } });
		});
		await settle();
		expect(stored(seen.server.doc)).toEqual(
			asStored([...nodes, p(t("typed end"))]),
		);
	});

	it("says which are inline and which cannot be edited by their marks", async () => {
		const { editor } = await open(PAGE);
		const at = (ref: string) => editor.api.node(refPath(editor, ref))?.[0];
		expect(editor.api.isInline(at("paragraph") as never)).toBe(true);
		expect(editor.api.isVoid(at("paragraph") as never)).toBe(true);
		expect(editor.api.isInline(at("top") as never)).toBe(false);
		expect(editor.api.isVoid(at("top") as never)).toBe(true);
		expect(editor.api.isVoid(at("a-group") as never)).toBe(false);
		// the marks count only where no plugin knows the type
		expect(
			editor.api.isVoid({ type: "p", neoVoid: true, children: [] } as never),
		).toBe(false);
		expect(
			editor.api.isInline({
				type: "p",
				neoInline: true,
				children: [],
			} as never),
		).toBe(false);
	});

	it("shows them quietly, and their own text stays", async () => {
		const { container } = await open(PAGE);
		const notes = [...container.querySelectorAll("[data-neo-later]")];
		// every element without editable text, and nothing else
		const voids = later(PAGE).filter((node) => node.neoVoid === true);
		expect(notes).toHaveLength(voids.length);
		for (const note of notes) {
			expect(note.textContent).toBe("Needs a newer neod");
			expect(note.getAttribute("contenteditable")).toBe("false");
		}
		expect(container.textContent).toContain("marked words");
		expect(container.textContent).toContain("text of a later block");
		expect(container.textContent).toContain("nested before");
	});

	it("keeps them through typing beside them, on two devices", async () => {
		const first = await open(PAGE);
		const second = await device(first.server);
		const refs = [
			"paragraph",
			"heading",
			"callout",
			"toggle",
			"list",
			"column",
			"header",
			"cell",
			"group",
			"nested",
		];
		for (const [i, ref] of refs.entries()) {
			// each in its own task, as two people type
			await act(async () => {
				const who = i % 2 ? second.editor : first.editor;
				const path = refPath(who, ref);
				// right after the element, in the text that follows it
				const point = who.api.after(path, { unit: "offset" });
				who.tf.insertText("typed ", { at: point });
				who.tf.insertText("also ", { at: who.api.before(path) });
			});
		}
		await settle();
		const content = stored(first.server.doc);
		// the chips and boxes as they were, and every other element of the later version with its attributes
		const kept = (nodes: Node[]) =>
			later(nodes).map((node) =>
				node.neoVoid ? node : { ...node, children: undefined },
			);
		expect(kept(content)).toEqual(kept(asStored(PAGE)));
		expect(withoutOwnIds(first.content(), content)).toEqual(content);
		expect(withoutOwnIds(second.content(), content)).toEqual(content);
		const all = JSON.stringify(content);
		expect(all.match(/typed /g)).toHaveLength(refs.length);
		expect(all.match(/also /g)).toHaveLength(refs.length);
	});

	it("does not put typed text into one, and Enter on a box keeps it", async () => {
		const { editor, server } = await open([box("top"), line("one"), p(t(""))]);
		await act(async () => {
			editor.tf.select(refPath(editor, "top").concat(0));
			editor.tf.insertText("lost?");
		});
		await act(async () => {
			editor.tf.select(refPath(editor, "one").concat(0));
			editor.tf.insertText("lost?");
		});
		await settle();
		expect(later(stored(server.doc))).toEqual(
			later(asStored([box("top"), line("one")])),
		);
		await act(async () => {
			editor.tf.select(refPath(editor, "top").concat(0));
			editor.tf.insertBreak();
		});
		await settle();
		expect(later(stored(server.doc)).map((n) => n.ref)).toEqual(["top", "one"]);
	});

	it("is not turned into another block", async () => {
		const { editor, server } = await open([box("top"), p(t(""))]);
		await act(async () => {
			setBlockType(editor, "h1", { at: [0] });
			setBlockType(editor, "code_block", { at: [0] });
			setBlockType(editor, "blockquote", { at: [0] });
			setBlockType(editor, "action_three_columns", { at: [0] });
			editor.tf.select([0, 0]);
			setBlockType(editor, "h1");
			setBlockType(editor, "blockquote");
		});
		await settle();
		expect(stored(server.doc)).toEqual(asStored([box("top"), p(t(""))]));
	});

	it("is deleted as a whole with Backspace", async () => {
		const { editor, server } = await open([
			line("one"),
			box("top"),
			p(t("next")),
		]);
		await act(async () => {
			const after = editor.api.after(refPath(editor, "one"), {
				unit: "offset",
			});
			editor.tf.select(after as never);
			editor.tf.deleteBackward("character");
		});
		await settle();
		expect(later(stored(server.doc))).toEqual([box("top")]);
		expect(JSON.stringify(stored(server.doc))).toContain(
			"one before  one after",
		);
		await act(async () => {
			editor.tf.select({ path: textPath(editor, "next"), offset: 0 });
			editor.tf.deleteBackward("character");
		});
		await settle();
		expect(later(stored(server.doc))).toEqual([]);
		expect(JSON.stringify(stored(server.doc))).toContain("next");
	});

	it("is copied and pasted with all it holds", async () => {
		const { editor, server } = await open([
			line("one"),
			box("top", { data: { deep: ["x"] } }),
			p(t("end")),
		]);
		await act(async () => {
			const data = new Map<string, string>();
			const transfer = {
				getData: (type: string) => data.get(type) ?? "",
				setData: (type: string, value: string) => data.set(type, value),
				types: [] as string[],
				files: [] as never,
			} as unknown as DataTransfer;
			editor.tf.select({
				anchor: editor.api.start([0]) as never,
				focus: editor.api.end([2]) as never,
			});
			(
				editor as unknown as { setFragmentData(d: DataTransfer): void }
			).setFragmentData(transfer);
			editor.tf.select(editor.api.end([2]) as never);
			editor.tf.insertData(transfer);
		});
		await settle();
		const found = later(stored(server.doc));
		const original = later(
			asStored([line("one"), box("top", { data: { deep: ["x"] } })]),
		);
		// a pasted block gets an id of its own
		const twice = [...original, ...original];
		expect(withoutOwnIds(found, twice)).toEqual(twice);
	});

	it("stays when a block is inserted or merged beside it", async () => {
		const { editor, server } = await open([
			p(chip("alone")),
			p(t("next")),
			box("top"),
			p(t("end")),
		]);
		await act(async () => {
			editor.tf.select({ path: textPath(editor, "next"), offset: 0 });
			editor.tf.deleteBackward("character");
		});
		await act(async () => {
			editor.tf.select(refPath(editor, "top").concat(0));
			insertBlock(editor, "h2");
		});
		await settle();
		expect(later(stored(server.doc)).map((n) => n.ref)).toEqual([
			"alone",
			"top",
		]);
	});

	it("keeps its type under the shortcuts for headings, quotes and code", async () => {
		const { editor, server } = await open([box("top"), p(t(""))]);
		await act(async () => {
			editor.tf.select([0, 0]);
			editor.tf.toggleBlock("h1");
			editor.tf.toggleBlock("blockquote", { wrap: true });
		});
		await settle();
		expect(stored(server.doc)).toEqual(asStored([box("top"), p(t(""))]));
	});

	it("is moved with all it holds", async () => {
		const { editor, server } = await open([
			box("top"),
			line("one"),
			p(t("end")),
		]);
		await act(async () => editor.tf.moveNodes({ at: [0], to: [1] }));
		await settle();
		expect(stored(server.doc)).toEqual(
			asStored([line("one"), box("top"), p(t("end"))]),
		);
	});
});
