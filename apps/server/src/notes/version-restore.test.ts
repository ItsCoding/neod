// What a restore does to text that a device types meanwhile: two Yjs documents, one is the server, one has not heard of the
// restore yet, and they are merged afterwards.

import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { slateNodesToInsertDelta, yTextToSlateElement } from "@slate-yjs/core";
import { afterEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { startApp } from "../../test/notes-today.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import type { NotesLive } from "./events.js";
import { matchBlocks } from "./version-match.js";
import { replaceBlocks, restoreVersion } from "./version-restore.js";
import { canonicalContent, createNoteVersions } from "./versions.js";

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

	test("a link stays also when the words before and after it change", () => {
		const url = "https://example.com/a";
		const now = el("p", [t("now see "), link(url, "here"), t(" for more")]);
		const then = el("p", [t("then read "), link(url, "here"), t(", please")]);
		const page = pageWith([now]);
		at(page.device, 0, 0).insert(4, " too");
		page.restore([then]);
		page.merge();
		expect(read(page.server)).toEqual(
			canonical([
				el("p", [t("then read "), link(url, "here too"), t(", please")]),
			]),
		);
	});

	test("a link stays also in a very long block", () => {
		const url = "https://example.com/a";
		const block = (word: string) =>
			el("p", [
				t(`${word} ${"x".repeat(3000)}`),
				link(url, "here"),
				t(`${"y".repeat(3000)} ${word}`),
			]);
		const page = pageWith([block("new")]);
		at(page.device, 0, 0).insert(4, " too");
		page.restore([block("old")]);
		page.merge();
		expect(texts(page.server)[0]).toContain("here too");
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

describe("a change of formatting is small", () => {
	const long = "some words to fill it ".repeat(250);
	const mention = el("mention", [t("")], { value: "someone" });

	/** Restores and returns how many delta ops the longest change to one element had, and how much the page grew. */
	function measured(now: Node, then: Node) {
		const page = pageWith([now]);
		const size = () => Y.encodeStateAsUpdate(page.server).length;
		const before = size();
		const apply = vi.spyOn(Y.XmlText.prototype, "applyDelta");
		page.restore([then]);
		const ops = Math.max(
			...apply.mock.calls.map((call) => (call[0] as unknown[]).length),
		);
		apply.mockRestore();
		expect(read(page.server)).toEqual(canonical([then]));
		page.merge();
		return { ops, grown: size() - before };
	}

	test.each([
		["bold comes on plain text", p(long), el("p", [t(long, { bold: true })])],
		["bold goes from plain text", el("p", [t(long, { bold: true })]), p(long)],
		[
			"a link's text",
			el("p", [link("https://example.com/a", long)]),
			el("p", [
				el("a", [t(long, { italic: true })], {
					url: "https://example.com/a",
				}),
			]),
		],
		[
			"text around another inline element",
			el("p", [t(long), mention, t(long)]),
			el("p", [t(long, { bold: true }), mention, t(long, { bold: true })]),
		],
	])("%s", (_name, now, then) => {
		const { ops, grown } = measured(now, then);
		expect(ops).toBeLessThanOrEqual(5);
		expect(grown).toBeLessThan(500);
	});
});

describe("text typed during a restore stays", () => {
	const items = (words: string, indent: number) =>
		Array.from({ length: 250 }, (_, i) =>
			p(`item ${i} ${words}`, { indent, listStyleType: "disc" }),
		);

	test.each([
		["indented otherwise", "stays the same"],
		["reworded too", "was written anew here"],
	])("250 paragraphs %s, and one added since", (_name, words) => {
		const page = pageWith([...items("stays the same", 2), p("added")]);
		at(page.device, 100).insert(0, "typed ");
		page.restore(items(words, 1));
		page.merge();
		expect(texts(page.server)[100]).toBe(`typed item 100 ${words}`);
		expect(texts(page.server)).toHaveLength(250);
	});

	test("a reworded block, when the counts differ", () => {
		const page = pageWith([
			p("Buy apples and pears at the market tomorrow morning"),
			p("added"),
		]);
		at(page.device, 0).insert(0, "typed ");
		page.restore([p("Tomorrow we get the pears and apples from a market")]);
		page.merge();
		expect(texts(page.server)[0]).toContain("typed ");
	});

	test("blocks with nothing alike are paired by their place", () => {
		const page = pageWith([p("completely different"), p("added")]);
		at(page.device, 0).insert(0, "typed ");
		page.restore([p("nothing in common"), p("second"), p("third")]);
		page.merge();
		expect(texts(page.server)[0]).toBe("typed nothing in common");
	});

	test("likeness goes before place", () => {
		const page = pageWith([p("call the plumber about the sink"), p("x")]);
		at(page.device, 0).insert(0, "typed ");
		page.restore([p("a new first line"), p("call a plumber for that sink")]);
		page.merge();
		expect(texts(page.server)).toEqual([
			"a new first line",
			"typed call a plumber for that sink",
		]);
	});

	test("an id that many blocks have says nothing about which is which", () => {
		const same = (text: string) => p(text, { id: "one" });
		const version = [
			same("Groceries"),
			same("milk and eggs"),
			same("call the plumber"),
			same("end"),
		];
		const page = pageWith([
			same("Groceries"),
			same("a line added since"),
			same("milk and oat eggs"),
			same("call the plumber today"),
			same("end"),
		]);
		at(page.device, 3).insert(0, "typed ");
		page.restore(version);
		page.merge();
		expect(texts(page.server)[2]).toBe("typed call the plumber");
	});

	test("an id does not put a block onto an empty line that has it too", () => {
		const page = pageWith([
			p("", { id: "a" }),
			p("milk and fresh eggs", { id: "b" }),
		]);
		at(page.device, 1).insert(0, "typed ");
		page.restore([p("milk and eggs", { id: "a" })]);
		page.merge();
		expect(texts(page.server)).toEqual(["typed milk and eggs"]);
	});

	test("a link the version has keeps its text when a link before it goes", () => {
		const a = link("https://example.com/a", "first");
		const b = link("https://example.com/b", "second");
		const page = pageWith([el("p", [t("see "), a, t(" and "), b])]);
		at(page.device, 0, 1).insert(3, "typed");
		page.restore([el("p", [t("only "), b, t(" now")])]);
		page.merge();
		expect(texts(page.server)[0]).toContain("typed");
	});

	test.each([
		[
			"2,100 blocks, with 200 added at the top and one at the end",
			2100,
			(now: Node[]) => [
				...Array.from({ length: 200 }, (_, i) => p(`added at the top ${i}`)),
				...now,
				p("added at the end"),
			],
		],
		[
			"300 reworded and 500 added lines",
			300,
			(now: Node[]) => [
				...Array.from({ length: 500 }, (_, i) => p(`fresh${i} new${i}`)),
				...now.map((_, i) => p(`line${i} about thing${i} once more`)),
			],
		],
	])("%s", (_name, count, edit) => {
		const version = Array.from({ length: count }, (_, i) =>
			p(`line${i} about thing${i}`),
		);
		const now = edit(version);
		const page = pageWith(now);
		const added = now.length - count;
		const types = (
			contentOf(page.device).toDelta() as { insert: Y.XmlText }[]
		).map((op) => op.insert);
		// every line the version has, where it is on the page now
		const first = texts(page.device).findIndex((x) => x.startsWith("line0 "));
		expect(first).toBeLessThanOrEqual(added);
		page.device.transact(() => {
			for (let i = 0; i < count; i += 1)
				types[first + i]?.insert(0, `typed${i} `);
		});
		page.restore(version);
		page.merge();
		expect(texts(page.server)).toEqual(
			version.map((block, i) => `typed${i} ${textOf(block)}`),
		);
	});
});

describe("a very long block", () => {
	test("is put in anew, not compared character by character", () => {
		const long = (end: string) => p(`${"some words ".repeat(50_000)}${end}`);
		const page = pageWith([long("new"), p("short, new")]);
		const [first, second] = [at(page.server, 0), at(page.server, 1)];
		page.restore([long("old"), p("short, old")]);
		page.merge();
		expect(at(page.server, 0)).not.toBe(first);
		expect(at(page.server, 1)).toBe(second);
		expect(texts(page.server)).toEqual([textOf(long("old")), "short, old"]);
	});

	test("500 long paragraphs that start the same are matched soon", () => {
		const start = "the same words at the start of every paragraph ".repeat(85);
		const list = (end: string) =>
			Array.from({ length: 500 }, (_, i) => p(`${start}${end}${i}`));
		const [now, then] = [list("new"), list("old")];
		const began = performance.now();
		matchBlocks(now, then);
		expect(performance.now() - began).toBeLessThan(3000);
	}, 60_000);
});

describe("a restore on the app", () => {
	const cleanup: (() => Promise<void> | void)[] = [];
	afterEach(async () => {
		for (const fn of cleanup.splice(0).reverse()) await fn();
	});

	async function app() {
		const db = openDb(":memory:");
		runMigrations(db);
		const running = await startApp(db);
		cleanup.push(async () => {
			await running.close();
			db.$client.close();
		});
		const versions = createNoteVersions({ db, clock: () => running.clock.now });
		const live = (running.app as unknown as { notesLive: NotesLive }).notesLive;
		const noteId = running.store.create({
			parentId: null,
			kind: "page",
			title: "P",
		}).id;
		const keep = (blocks: unknown[]) =>
			versions.save({
				noteId,
				at: 1,
				device: "",
				reason: "edit",
				json: canonicalContent(blocks),
			});
		/** The page as the store has it. */
		const stored = () => {
			const doc = new Y.Doc();
			const saved = running.store.loadDoc(noteId);
			if (saved.snapshot) Y.applyUpdate(doc, saved.snapshot);
			for (const update of saved.updates) Y.applyUpdate(doc, update.bytes);
			return doc;
		};
		const clients = () =>
			Y.decodeStateVector(Y.encodeStateVector(stored())).size;
		return { versions, live, noteId, keep, stored, clients, running };
	}

	test("the change is made once, also when its size is checked", async () => {
		const env = await app();
		let made = 0;
		env.live.edit(env.noteId, null, (content) => {
			made += 1;
			content.applyDelta(
				slateNodesToInsertDelta([p("once")] as never) as never,
			);
		});
		expect(made).toBe(1);
	});

	test("restores add one writer to the page, not one each", async () => {
		const env = await app();
		const one = env.keep([p("one")]);
		const two = env.keep([p("two")]);
		for (const id of [one, two, one, two, one])
			restoreVersion(env.versions, env.live, id, env.noteId, "");
		expect(env.clients()).toBe(1);
		expect(texts(env.stored())).toEqual(["one"]);
	});

	test("after a change that could not be saved the next one is made right", async () => {
		const env = await app();
		const one = env.keep([p("one")]);
		const two = env.keep([p("two, longer")]);
		restoreVersion(env.versions, env.live, one, env.noteId, "");
		const save = vi
			.spyOn(env.running.store, "appendUpdate")
			.mockImplementationOnce(() => {
				throw new Error("disk full");
			});
		expect(() =>
			restoreVersion(env.versions, env.live, two, env.noteId, ""),
		).toThrow();
		save.mockRestore();
		restoreVersion(env.versions, env.live, two, env.noteId, "");
		expect(texts(env.stored())).toEqual(["two, longer"]);
		expect(env.clients()).toBe(1);
	});

	test("onto a page nested too deeply says so and changes nothing", async () => {
		const env = await app();
		const id = env.keep([p("back again")]);
		let node: Node = t("deep");
		for (let i = 0; i < 140; i += 1) node = el("p", [node]);
		env.live.edit(env.noteId, null, (content) =>
			content.applyDelta(slateNodesToInsertDelta([node] as never) as never),
		);
		const state = () => Y.encodeStateVector(env.stored());
		const before = state();
		expect(() =>
			restoreVersion(env.versions, env.live, id, env.noteId, ""),
		).toThrow(
			expect.objectContaining({
				code: "INVALID",
				message:
					"This page is nested too deeply, so no version of it can be kept.",
			}),
		);
		expect(state()).toEqual(before);
	});

	test("onto an empty page keeps no blank version and offers no undo", async () => {
		const env = await app();
		const id = env.keep([p("back again")]);
		const done = restoreVersion(env.versions, env.live, id, env.noteId, "");
		expect(done).toEqual({ keptId: null });
		expect(env.versions.list(env.noteId).map((v) => v.id)).toEqual([id]);
	});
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
