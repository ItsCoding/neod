import { NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { slateNodesToInsertDelta, yTextToSlateElement } from "@slate-yjs/core";
import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import {
	applyPlan,
	hasOwnContent,
	keepReferences,
	planDoc,
	reference,
} from "./doc.js";

// Made-up sentences only.

const p = (text: string, more: Record<string, unknown> = {}) => ({
	type: "p",
	...more,
	children: [{ text }],
});
const ref = reference;
const want = (
	id: string,
	insertedAt: number | null = null,
	project = "p1",
) => ({ id, project, insertedAt });

function docOf(blocks: unknown[]) {
	const doc = new Y.Doc();
	const content = doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
	if (blocks.length > 0)
		content.applyDelta(slateNodesToInsertDelta(blocks as never));
	return { doc, content };
}
const blocksIn = (content: Y.XmlText): unknown[] =>
	content.length === 0 ? [] : (yTextToSlateElement(content).children as never);

/** Plans and applies, as a run does. */
function sync(
	content: Y.XmlText,
	wanted: ReturnType<typeof want>[],
	kept = wanted.map((w) => w.id),
) {
	const plan = planDoc(blocksIn(content), wanted, new Set(kept));
	applyPlan(content, plan);
	return plan;
}

describe("planDoc", () => {
	test("adds what is missing after the last paragraph of its project", () => {
		const plan = planDoc(
			[ref("a"), p("mine"), ref("x")],
			[want("a", 1), want("x", 1, "p2"), want("b"), want("c"), want("y")].map(
				(w) => (w.id === "y" ? { ...w, project: "p2" } : w),
			),
			new Set(["a", "b", "c", "x", "y"]),
		);
		expect(plan.insert).toEqual([
			{ id: "b", after: "a" },
			{ id: "c", after: "b" },
			{ id: "y", after: "x" },
		]);
		expect(plan.inserted).toEqual(["a", "x"]);
		expect(plan.remove).toEqual([]);
	});

	test("a project with none on the page goes to the end", () => {
		expect(planDoc([p("mine")], [want("a")], new Set(["a"])).insert).toEqual([
			{ id: "a", after: null },
		]);
	});

	test("one the owner took over is not put in again", () => {
		const plan = planDoc(
			[p("my wording", { from: "a" })],
			[want("a", 5)],
			new Set(["a"]),
		);
		expect(plan).toMatchObject({
			insert: [],
			taken: ["a"],
			removedByOwner: [],
		});
		// also inside a toggle, and also when neod has not seen its reference yet
		const nested = planDoc(
			[{ type: "toggle", children: [p("mine", { from: "a" })] }],
			[want("a")],
			new Set(["a"]),
		);
		expect(nested.insert).toEqual([]);
	});

	test("one the owner removed is not put in again; after undo it counts as present", () => {
		const gone = planDoc([p("mine")], [want("a", 5)], new Set(["a"]));
		expect(gone).toMatchObject({ insert: [], removedByOwner: ["a"] });
		const back = planDoc([p("mine"), ref("a")], [want("a", 5)], new Set(["a"]));
		expect(back).toMatchObject({
			insert: [],
			removedByOwner: [],
			inserted: ["a"],
		});
	});

	test("names only references nothing keeps", () => {
		const plan = planDoc(
			[
				ref("gone"),
				ref("hidden"),
				{
					type: "column_group",
					children: [{ type: "column", children: [ref("dropped")] }],
				},
				p("gone", { from: "gone" }),
			],
			[],
			new Set(["hidden"]),
		);
		expect(plan.remove).toEqual(["gone", "dropped"]);
	});
});

describe("applyPlan", () => {
	test("adds at the end and leaves every other block as it was", () => {
		const before = [
			{ type: "h2", children: [{ text: "Mine" }] },
			p("with ", { indent: 1, listStyleType: "disc" }),
			{
				type: "p",
				children: [
					{ text: "a " },
					{ text: "bold", bold: true },
					{ type: "a", url: "https://example.com", children: [{ text: "l" }] },
					{ text: "" },
				],
			},
		];
		const { content } = docOf(before);
		const had = blocksIn(content);
		sync(content, [want("a")]);
		expect(blocksIn(content)).toEqual([...had, ref("a")]);
	});

	test("adds to a page with nothing on it", () => {
		const { content } = docOf([]);
		sync(content, [want("a"), want("b")]);
		expect(blocksIn(content)).toEqual([ref("a"), ref("b")]);
	});

	test("adds after the block that holds the reference before it", () => {
		const { content } = docOf([
			{ type: "toggle", children: [p("in"), ref("a")] },
			p("after"),
		]);
		sync(content, [want("a", 1), want("b")]);
		expect(blocksIn(content)).toMatchObject([
			{ type: "toggle" },
			ref("b"),
			p("after"),
		]);
	});

	test("takes out nested references, and leaves a block a line to type in", () => {
		const { content } = docOf([
			p("keep"),
			{
				type: "column_group",
				children: [{ type: "column", children: [ref("a")] }],
			},
			ref("a"),
		]);
		sync(content, []);
		expect(blocksIn(content)).toEqual([
			p("keep"),
			{
				type: "column_group",
				children: [{ type: "column", children: [p("")] }],
			},
		]);
	});

	test("text typed between two references survives ten rounds of add, rewrite and drop", () => {
		const { content } = docOf([ref("a"), p("typed by the owner"), ref("b")]);
		let wanted = [want("a", 1), want("b", 1)];
		for (let round = 0; round < 10; round++) {
			// a rewrite changes no reference; a drop takes one, an add brings one
			wanted = [...wanted.slice(1), want(`n${round}`)];
			sync(content, wanted);
			wanted = wanted.map((w) => ({ ...w, insertedAt: 1 }));
			expect(
				blocksIn(content).filter((b) => (b as { type: string }).type === "p"),
			).toEqual([p("typed by the owner")]);
		}
		expect(blocksIn(content)).toEqual([
			p("typed by the owner"),
			...wanted.map((w) => ref(w.id)),
		]);
	});

	test("typing while neod inserts keeps both", () => {
		const server = docOf([p("Line one")]);
		const tab = new Y.Doc();
		Y.applyUpdate(tab, Y.encodeStateAsUpdate(server.doc));
		const typed = tab.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
		const block = (typed.toDelta() as { insert: Y.XmlText }[])[0]?.insert;
		block?.insert(8, " and more");
		typed.applyDelta([{ retain: 1 }, ...slateNodesToInsertDelta([p("New")])]);
		sync(server.content, [want("a")]);
		const a = Y.encodeStateAsUpdate(server.doc);
		const b = Y.encodeStateAsUpdate(tab);
		Y.applyUpdate(server.doc, b);
		Y.applyUpdate(tab, a);
		expect(blocksIn(server.content)).toEqual(blocksIn(typed));
		expect(blocksIn(typed)).toEqual(
			expect.arrayContaining([p("Line one and more"), p("New"), ref("a")]),
		);
		expect(blocksIn(typed)).toHaveLength(3);
	});

	test("an offline copy that edited the page merges without loss", () => {
		const server = docOf([ref("a"), p("mine")]);
		const offline = new Y.Doc();
		Y.applyUpdate(offline, Y.encodeStateAsUpdate(server.doc));
		const theirs = offline.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
		sync(server.content, [want("a", 1), want("b")]);
		sync(server.content, [want("b", 1), want("c")]);
		// meanwhile, away: the owner typed, and took "a" over
		theirs.applyDelta([
			{ delete: 1 },
			...slateNodesToInsertDelta([p("in my words", { from: "a" })]),
			{ retain: 1 },
			...slateNodesToInsertDelta([p("typed away")]),
		]);
		Y.applyUpdate(server.doc, Y.encodeStateAsUpdate(offline));
		const after = blocksIn(server.content);
		expect(after).toEqual(
			expect.arrayContaining([
				p("in my words", { from: "a" }),
				p("mine"),
				p("typed away"),
				ref("b"),
				ref("c"),
			]),
		);
		expect(after).toHaveLength(5);
	});

	test("a reference somebody typed into stays, as a paragraph of theirs", () => {
		const { content } = docOf([
			{ ...ref("gone"), children: [{ text: "typed into it" }] },
			ref("empty"),
			p("mine"),
		]);
		applyPlan(content, { insert: [], remove: ["gone", "empty"] });
		expect(blocksIn(content)).toEqual([p("typed into it"), p("mine")]);
		expect(
			hasOwnContent([{ ...ref("a"), children: [{ text: "typed into it" }] }]),
		).toBe(true);
		expect(hasOwnContent([ref("a")])).toBe(false);
	});

	test("twice equals once", () => {
		const { doc, content } = docOf([p("mine")]);
		sync(content, [want("a")]);
		const once = blocksIn(content);
		let updates = 0;
		doc.on("update", () => updates++);
		sync(content, [want("a", 1)]);
		expect(blocksIn(content)).toEqual(once);
		expect(updates).toBe(0);
	});
});

describe("keepReferences, for restoring an old version", () => {
	test("keeps the paragraphs the page has now, where they stood", () => {
		expect(
			keepReferences(
				[p("new intro"), ref("a"), p("two"), ref("b")],
				[p("old intro"), ref("a"), p("old two")],
			),
		).toEqual([p("old intro"), ref("a"), ref("b"), p("old two")]);
	});

	test("puts those with no neighbour left at the end", () => {
		expect(keepReferences([ref("a"), p("x")], [p("old")])).toEqual([
			p("old"),
			ref("a"),
		]);
	});

	test("adds none the version shows already, as itself or in the owner's words", () => {
		const version = [ref("a"), p("mine", { from: "b" })];
		expect(keepReferences([ref("a"), ref("b")], version)).toEqual(version);
	});
});
