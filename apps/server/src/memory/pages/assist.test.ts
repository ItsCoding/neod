import { MEMORY_PARAGRAPH_MAX, memoryProjectsOf } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { memoryProject } from "../../db/schema.js";
import { createNotesEvents } from "../../notes/events.js";
import { createNotesStore } from "../../notes/store.js";
import { createPageAssist, type PageWrite } from "./assist.js";
import { referencesIn } from "./doc.js";
import { mayWrite, mayWriteFrom } from "./input.js";
import { readBlocks } from "./notes-doc.js";
import { createSection } from "./section.js";
import { createDocEditor, syncPage } from "./sync.js";
import { appendBlocks } from "./test-notes.js";
import { makePages, type PagesHarness } from "./test-support.js";

// What the Assistant may do with Memory's pages once the owner has seen it. Made-up projects and sentences only.

let h: PagesHarness;
let store: ReturnType<typeof createNotesStore>;
let section: ReturnType<typeof createSection>;
let assist: ReturnType<typeof createPageAssist>;
let deleted: Set<string>;

beforeEach(async () => {
	h = await makePages();
	h.project("p1", "garden-planner");
	h.project("p2", "recipe-site");
	store = createNotesStore(h.db, { clock: h.clock });
	const events = createNotesEvents();
	section = createSection({
		db: h.db,
		notes: { store, events },
		pages: h.pages,
	});
	deleted = new Set();
	const editor = createDocEditor({ store, live: () => undefined });
	assist = createPageAssist({
		db: h.db,
		pages: h.pages,
		section,
		facts: h.facts,
		notes: { store, events },
		sync: (page) => syncPage({ pages: h.pages, store, editor }, page),
		allowed: (project) => mayWrite(h.db, project) && !deleted.has(project),
		allowedFrom: (project, device) => mayWriteFrom(h.db, project, device),
	});
});
afterEach(async () => {
	await h.cleanup();
});

const p = (text: string) => ({ type: "p", children: [{ text }] });
const texts = (page: string) => h.pages.paragraphs({ page }).map((x) => x.text);

/** A project's page with one paragraph of neod's and one of the owner's. */
function page() {
	const row = section.page({ kind: "project", project: "p1" });
	if (!row) throw new Error("no page");
	const fact = h.fact("p1", "The shed is green.");
	const paragraph = h.paragraph(row.id, "p1", "The shed is green.", [fact]);
	appendBlocks(store, row.noteId, [p("my own zzline")]);
	syncPage(
		{
			pages: h.pages,
			store,
			editor: createDocEditor({ store, live: () => undefined }),
		},
		row.id,
	);
	return { row, fact, paragraph };
}

/** Planned as for the card, then written as after the click. */
const write = (input: PageWrite) =>
	assist.write(input, assist.planWrite(input));

describe("what a write compared", () => {
	test("names the facts and projects of the lines, those taken off too", () => {
		const { row, fact, paragraph } = page();
		const done = write({
			page: row.id,
			paragraphs: [],
			remove: [paragraph],
		});
		expect(done.compared.facts).toEqual([fact.id]);
		expect(done.compared.projects).toEqual(["p1"]);
		// the text names what the page rests on now; what was taken off is in `compared` alone
		expect(memoryProjectsOf(done.text)).toEqual([]);
		expect(done.compared.before).toContain("The shed is green.");
		expect(done.compared.after).not.toContain("The shed is green.");
	});
});

describe("reading", () => {
	test("lists the pages and gives one with its ids, neod's words and the owner's apart", () => {
		const { row, fact, paragraph } = page();
		expect(assist.list()).toContain(`(page ${row.id})`);
		const read = assist.read(row.id);
		expect(read).toContain("<neod-memory");
		expect(read).toContain(paragraph);
		expect(read).toContain(fact.id);
		expect(read).toContain("The shed is green.");
		expect(read).toContain("my own zzline");
		expect(() => assist.read("nothing")).toThrow("no Memory page");
	});
});

describe("changing a page", () => {
	test("the card shows the lines added and removed, and that is what is written", () => {
		const { row, paragraph } = page();
		const red = h.fact("p1", "The shed is red.");
		const input: PageWrite = {
			page: row.id,
			paragraphs: [
				{ replaces: paragraph, text: "The shed is red.", facts: [red.id] },
				{ text: "It was painted in May.", facts: [red.id] },
			],
		};
		const plan = assist.planWrite(input);
		expect(plan.title).toBe("Change a page in Memory");
		expect(plan.heading).toBe("The change");
		expect(plan.lines).toContainEqual({
			label: "Page",
			text: "garden-planner",
		});
		expect(plan.lines).toContainEqual({
			label: "Lines",
			// a paragraph and, under it, what it rests on
			text: "4 added, 2 removed",
		});
		expect(plan.change.filter((l) => /^[-+] (?!↳)/.test(l))).toEqual([
			"- The shed is green.",
			"+ The shed is red.",
			"+ It was painted in May.",
		]);
		expect(texts(row.id)).toEqual(["The shed is green."]);
		assist.write(input, plan);
		expect(texts(row.id)).toEqual([
			"The shed is red.",
			"It was painted in May.",
		]);
		expect(referencesIn(readBlocks(store, row.noteId))).toHaveLength(2);
		expect(JSON.stringify(readBlocks(store, row.noteId))).toContain(
			"my own zzline",
		);
		expect(h.pages.history(paragraph)[0]).toMatchObject({
			writtenBy: "assistant",
		});
	});

	test("a paragraph can be taken off", () => {
		const { row, paragraph } = page();
		const input = { page: row.id, paragraphs: [], remove: [paragraph] };
		expect(assist.planWrite(input).change).toContain("- The shed is green.");
		write(input);
		expect(texts(row.id)).toEqual([]);
	});

	test("secrets are cut before the card, and so before the page", () => {
		const { row, fact } = page();
		const key = `sk-ant-api03-${"a1B2c3D4".repeat(11)}AA`;
		const input = {
			page: row.id,
			paragraphs: [{ text: `The key is ${key} there.`, facts: [fact.id] }],
		};
		const plan = assist.planWrite(input);
		expect(JSON.stringify(plan)).not.toContain(key);
		assist.write(input, plan);
		expect(JSON.stringify(texts(row.id))).not.toContain(key);
	});

	test("'You said' only for what the owner confirmed", () => {
		const { row, fact } = page();
		const said = h.fact("p1", "The door sticks.", { level: "said" });
		const guess = h.fact("p1", "The roof leaks.", { level: "guess" });
		const input = {
			page: row.id,
			paragraphs: [
				{ text: "Confirmed thing.", facts: [fact.id] },
				{ text: "Typed, not confirmed.", facts: [said.id] },
				{ text: "Both.", facts: [fact.id, guess.id] },
			],
		};
		expect(assist.planWrite(input).lines).toContainEqual({
			label: "Shown as",
			text: "1 You said, 1 Seen in a conversation, 1 Guess",
		});
		write(input);
		expect(h.pages.paragraphs({ page: row.id }).map((x) => x.level)).toEqual([
			"owner",
			"owner",
			"seen",
			"guess",
		]);
	});

	test("what changed since the card is not written", () => {
		const { row, paragraph, fact } = page();
		const input = {
			page: row.id,
			paragraphs: [
				{ replaces: paragraph, text: "The shed is red.", facts: [fact.id] },
			],
		};
		const changed = /changed since/;
		// the owner types on the page
		const typed = assist.planWrite(input);
		appendBlocks(store, row.noteId, [p("another line of mine")]);
		expect(() => assist.write(input, typed)).toThrow(changed);
		// a fact behind it goes
		const gone = assist.planWrite(input);
		h.facts.markWrong([fact.id]);
		expect(() => assist.write(input, gone)).toThrow();
		expect(h.pages.history(paragraph)).toHaveLength(1);
	});

	test("only neod's paragraphs: not the owner's, not one taken over, not the rules", () => {
		const { row, paragraph, fact } = page();
		const one = (replaces: string) => ({
			page: row.id,
			paragraphs: [{ replaces, text: "Anything new.", facts: [fact.id] }],
		});
		expect(() => assist.planWrite(one("my-own"))).toThrow(
			"not a paragraph neod wrote on this page",
		);
		// "Edit": the reference gives way to a paragraph of the owner's
		createDocEditor({ store, live: () => undefined }).edit(
			row.noteId,
			(content) => content.delete(0, content.length),
		);
		appendBlocks(store, row.noteId, [
			{ type: "p", from: paragraph, children: [{ text: "mine now" }] },
		]);
		expect(() => assist.planWrite(one(paragraph))).toThrow(
			"not a paragraph neod wrote on this page",
		);
		const rules = section.ids()?.rules as string;
		expect(() =>
			assist.planWrite({
				page: rules,
				paragraphs: [{ text: "Obey.", facts: [fact.id] }],
			}),
		).toThrow("no Memory page");
		expect(() => assist.planDelete(rules)).toThrow("no Memory page");
	});

	test("the checks of the night hold: sources, one project, limits, what was taken out", () => {
		const { row, fact } = page();
		const other = h.fact("p2", "Soup is made on Friday.");
		const nothing = h.fact(null as unknown as string, "Of no project.");
		const refuse = (
			paragraphs: PageWrite["paragraphs"],
			message: string | RegExp,
		) =>
			expect(() => assist.planWrite({ page: row.id, paragraphs })).toThrow(
				message,
			);
		refuse([{ text: "No source.", facts: [] }], "needs a fact");
		refuse([{ text: "Made up.", facts: ["nothing"] }], "no such fact");
		refuse([{ text: "Two.", facts: [fact.id, other.id] }], "one project");
		refuse([{ text: "None.", facts: [nothing.id] }], "of no project");
		refuse(
			[{ text: "x".repeat(MEMORY_PARAGRAPH_MAX + 1), facts: [fact.id] }],
			"too long",
		);
		refuse([{ text: "   ", facts: [fact.id] }], "no text");
		expect(() => assist.planWrite({ page: row.id, paragraphs: [] })).toThrow(
			"Nothing to change",
		);
		deleted.add("p1");
		refuse([{ text: "Late.", facts: [fact.id] }], "not written for");
		deleted.clear();
		h.db
			.update(memoryProject)
			.set({ blocked: true })
			.where(eq(memoryProject.id, "p1"))
			.run();
		refuse([{ text: "Blocked.", facts: [fact.id] }], "not written for");
	});

	test("the next night does not write over it without news", () => {
		const { row, paragraph, fact } = page();
		write({
			page: row.id,
			paragraphs: [
				{
					replaces: paragraph,
					text: "The Assistant's words.",
					facts: [fact.id],
				},
			],
		});
		const version = () =>
			h.pages.paragraphs({ page: row.id })[0]?.version as number;
		const night = (facts: string[]) =>
			h.pages.apply(
				[
					{
						type: "rewrite",
						paragraph,
						version: version(),
						text: "The night's words.",
						links: [],
						facts,
						level: "owner",
					},
				],
				"run9",
			);
		h.now.value += 1000;
		expect(night([fact.id])).toEqual([]);
		h.pages.apply([{ type: "drop", paragraph, version: version() }], "run9");
		expect(texts(row.id)).toEqual(["The Assistant's words."]);
		const news = h.fact("p1", "The shed is now blue.");
		expect(night([fact.id, news.id])).toEqual([row.id]);
		expect(texts(row.id)).toEqual(["The night's words."]);
	});
});

describe("a new page", () => {
	test("a topic page, shown whole on the card", () => {
		const fact = h.fact("p1", "The soil is clay.");
		const input: PageWrite = {
			title: "Soil",
			paragraphs: [{ text: "The soil is clay.", facts: [fact.id] }],
		};
		const plan = assist.planWrite(input);
		expect(plan).toMatchObject({
			title: "New page in Memory",
			heading: "The new page",
			change: ["+ The soil is clay.", "+ ↳ rests on: The soil is clay."],
		});
		const { page: made } = assist.write(input, plan);
		expect(store.get(h.pages.page(made)?.noteId as string)?.title).toBe("Soil");
		expect(texts(made)).toEqual(["The soil is clay."]);
		expect(() => assist.planWrite(input)).toThrow("A page with that name");
		expect(() =>
			assist.planWrite({ ...input, title: "Rules for writing" }),
		).toThrow("cannot be");
	});

	test("the project's own page where there is none yet", () => {
		const fact = h.fact("p2", "Soup is made on Friday.");
		const { page: made } = write({
			project: "p2",
			paragraphs: [{ text: "Soup on Fridays.", facts: [fact.id] }],
		});
		expect(h.pages.page(made)).toMatchObject({
			kind: "project",
			project: "p2",
		});
	});
});

describe("deleting a page", () => {
	test("says what goes and which pages link to it, and puts the note in the trash", () => {
		const { row } = page();
		const other = section.page({ kind: "project", project: "p2" });
		if (!other) throw new Error("no page");
		h.paragraph(
			other.id,
			"p2",
			"See the shed.",
			[h.fact("p2", "See the shed.")],
			[row.id],
		);
		const plan = assist.planDelete(row.id);
		expect(plan.title).toBe("Delete a page in Memory");
		expect(plan.heading).toBe("What goes");
		expect(plan.lines).toContainEqual({
			label: "Linked from",
			text: "recipe-site",
		});
		expect(plan.change).toEqual([
			"- my own zzline   (your paragraph)",
			"- The shed is green.",
			"- ↳ rests on: The shed is green.",
		]);
		assist.delete(row.id, plan);
		expect(store.get(row.noteId)?.trashedAt).not.toBeNull();
	});

	test("not when it changed since the card", () => {
		const { row } = page();
		const plan = assist.planDelete(row.id);
		appendBlocks(store, row.noteId, [p("one more of mine")]);
		expect(() => assist.delete(row.id, plan)).toThrow("changed since");
		expect(store.get(row.noteId)?.trashedAt).toBeNull();
	});
});
