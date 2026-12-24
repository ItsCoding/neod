// What a restore does to text that a device types meanwhile: two Yjs documents, one is the server, one has not heard of the
// restore yet, and they are merged afterwards.

import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { slateNodesToInsertDelta, yTextToSlateElement } from "@slate-yjs/core";
import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { replaceBlocks } from "./version-restore.js";
import { canonicalContent } from "./versions.js";

type Node = { text?: string; children?: Node[]; [key: string]: unknown };

const t = (text: string, marks: Record<string, unknown> = {}) => ({
	text,
	...marks,
});
const el = (
	type: string,
	children: Node[],
	rest: Record<string, unknown> = {},
): Node => ({ type, ...rest, children });
const p = (text: string, rest: Record<string, unknown> = {}) =>
	el("p", [t(text)], rest);
const link = (url: string, text: string) => el("a", [t(text)], { url });

const contentOf = (doc: Y.Doc) => doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
const read = (doc: Y.Doc) =>
	JSON.parse(
		canonicalContent(yTextToSlateElement(contentOf(doc)).children),
	) as Node[];
const textOf = (node: Node): string =>
	node.text ?? (node.children ?? []).map(textOf).join("");
const texts = (doc: Y.Doc) => read(doc).map(textOf);
const canonical = (blocks: unknown) => JSON.parse(canonicalContent(blocks));

/** The XmlText at this place: a block, then an element inside it, and so on. */
function at(doc: Y.Doc, ...path: number[]): Y.XmlText {
	let node = contentOf(doc);
	for (const index of path) {
		let seen = 0;
		let found: Y.XmlText | undefined;
		for (const op of node.toDelta() as { insert: unknown }[]) {
			if (op.insert instanceof Y.XmlText) {
				if (seen === index) found = op.insert;
				seen += 1;
			}
		}
		node = found as Y.XmlText;
	}
	return node;
}

function pageWith(blocks: unknown[]) {
	const server = new Y.Doc();
	contentOf(server).applyDelta(
		slateNodesToInsertDelta(blocks as never) as never,
	);
	const device = new Y.Doc();
	Y.applyUpdate(device, Y.encodeStateAsUpdate(server));
	const restore = (version: unknown[]) =>
		server.transact(() => replaceBlocks(contentOf(server), version));
	const merge = () => {
		Y.applyUpdate(device, Y.encodeStateAsUpdate(server));
		Y.applyUpdate(server, Y.encodeStateAsUpdate(device));
		expect(read(device)).toEqual(read(server));
	};
	return { server, device, restore, merge };
}

describe("a restore changes a block in place", () => {
	test("text typed into a changed paragraph is on the page", () => {
		const page = pageWith([p("top"), p("the middle, new")]);
		at(page.device, 1).insert(0, "typed: ");
		page.restore([p("top"), p("the middle, old")]);
		page.merge();
		expect(texts(page.server)).toEqual(["top", "typed: the middle, old"]);
	});

	test.each([
		[
			"another type of heading",
			el("h2", [t("Plan")], { indent: 1 }),
			el("h2", [t("Plan")]),
		],
		[
			"a list item's state",
			p("Buy milk", { indent: 1, listStyleType: "todo", checked: true }),
			p("Buy milk", { indent: 1, listStyleType: "todo", checked: false }),
		],
		[
			"a link's address",
			el("p", [t("see "), link("https://example.com/b", "here")]),
			el("p", [t("see "), link("https://example.com/a", "here")]),
		],
		[
			"a mark that goes",
			el("p", [t("a "), t("bold", { bold: true }), t(" word")]),
			p("a bold word"),
		],
		[
			"a mark that comes",
			p("a bold word"),
			el("p", [t("a "), t("bold", { bold: true }), t(" word")]),
		],
		[
			"a picture's width",
			el("img", [t("")], { url: "/x", width: 100 }),
			el("img", [t("")], { url: "/x", width: 300 }),
		],
		["another heading level", el("h1", [t("Plan")]), el("h3", [t("Plan")])],
		["a paragraph that was a heading", el("h2", [t("Plan")]), p("Plan")],
	])("%s", (_name, now, then) => {
		const page = pageWith([now, p("end")]);
		const block = at(page.device, 0);
		block.insert(block.length, "+typed", {});
		page.restore([then, p("end")]);
		expect(read(page.server)).toEqual(canonical([then, p("end")]));
		page.merge();
		expect(texts(page.server)[0]).toContain("+typed");
		expect(texts(page.server)[0]?.replace("+typed", "")).toBe(
			textOf(then as Node),
		);
	});

	test("text typed inside a link whose address changes stays in the link", () => {
		const page = pageWith([
			el("p", [t("see "), link("https://example.com/b", "here")]),
		]);
		at(page.device, 0, 0).insert(4, " too");
		page.restore([el("p", [t("see "), link("https://example.com/a", "here")])]);
		page.merge();
		expect(read(page.server)).toEqual(
			canonical([
				el("p", [t("see "), link("https://example.com/a", "here too")]),
			]),
		);
	});

	test("a paragraph that is only a link is text all the same", () => {
		const page = pageWith([
			el("p", [link("https://example.com/b", "here")], { indent: 1 }),
		]);
		at(page.device, 0, 0).insert(4, " too");
		page.restore([el("p", [link("https://example.com/b", "here")])]);
		page.merge();
		expect(texts(page.server)).toEqual(["here too"]);
	});

	test("an edited paragraph keeps the typed text also when a block was added next to it", () => {
		const page = pageWith([p("Shopping list for Friday"), p("added later")]);
		at(page.device, 0).insert(0, "typed ");
		page.restore([p("Shopping list")]);
		page.merge();
		expect(texts(page.server)).toEqual(["typed Shopping list"]);
	});

	test("blocks with an id are paired by it", () => {
		const page = pageWith([p("new words", { id: "b" })]);
		at(page.device, 0).insert(0, "typed ");
		page.restore([p("something else", { id: "a" }), p("old", { id: "b" })]);
		page.merge();
		expect(texts(page.server)).toEqual(["something else", "typed old"]);
	});

	test("emoji are not cut in half", () => {
		const page = pageWith([p("a \u{1f600} b")]);
		page.restore([p("a \u{1f601} b")]);
		expect(texts(page.server)).toEqual(["a \u{1f601} b"]);
	});

	test.each([
		[
			"a table",
			el("table", [el("tr", [el("td", [p("new")])])]),
			el("table", [el("tr", [el("td", [p("old")])])]),
		],
		[
			"a code block",
			el("code_block", [el("code_line", [t("new")])]),
			el("code_block", [el("code_line", [t("old")])]),
		],
		["another kind of block", el("img", [t("")], { url: "/x" }), p("old")],
	])(
		"%s is replaced, and the page reads as the version",
		(_name, now, then) => {
			const page = pageWith([now]);
			page.restore([then]);
			expect(read(page.server)).toEqual(canonical([then]));
			page.merge();
		},
	);
});

describe("random pages", () => {
	// a small seeded generator, so that a failure can be repeated
	const random = (seed: number) => () => {
		seed = (seed * 48_271) % 2_147_483_647;
		return seed / 2_147_483_647;
	};

	function blocks(next: () => number): Node[] {
		const pick = <T>(list: T[]) => list[Math.floor(next() * list.length)] as T;
		const word = () => pick(["a", "bb", "ccc ", "d e", "\u{1f600}", "word "]);
		const words = () =>
			Array.from({ length: Math.floor(next() * 5) }, word).join("");
		const marks = () =>
			pick([{}, {}, { bold: true }, { italic: true }, { color: "#f00" }]);
		const leaves = () => {
			const out: Node[] = [t(words(), marks())];
			while (next() < 0.4) {
				if (next() < 0.4)
					out.push(
						link(`https://example.com/${pick(["a", "b"])}`, word()),
						t(words()),
					);
				else out.push(t(word(), marks()));
			}
			return out;
		};
		const block = (): Node => {
			const kind = next();
			if (kind < 0.1) return el("code_block", [el("code_line", [t(words())])]);
			if (kind < 0.2) return el("table", [el("tr", [el("td", [p(words())])])]);
			return el(
				pick(["p", "p", "p", "h2", "toggle"]),
				leaves(),
				next() < 0.3 ? { indent: pick([1, 2]) } : {},
			);
		};
		return Array.from({ length: 1 + Math.floor(next() * 6) }, block);
	}

	/** Blocks as the editor's binding reads them back (adjacent texts with the same marks are one). */
	function normal(list: Node[]): Node[] {
		const doc = pageWith(list).server;
		return read(doc);
	}

	test("a restore from any page to any other ends exactly as the version, and both devices agree", () => {
		for (let seed = 1; seed <= 500; seed += 1) {
			const next = random(seed);
			const now = blocks(next);
			// half of the time a changed copy of the same page, so that blocks are paired
			const then =
				next() < 0.5
					? blocks(next)
					: now.map((b) => (next() < 0.5 ? (blocks(next)[0] as Node) : b));
			const wanted = normal(then);
			const page = pageWith(now);
			const typing = at(page.device, Math.floor(next() * now.length));
			typing.insert(0, "#", {});
			page.restore(wanted);
			expect(read(page.server), `seed ${seed}`).toEqual(wanted);
			page.merge();
		}
	});
});
