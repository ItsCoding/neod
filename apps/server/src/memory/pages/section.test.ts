import { MEMORY_RULES_TITLE, MEMORY_UNTITLED_TOPIC } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { memoryFlag } from "../../db/schema.js";
import { createNotesEvents, type NotesChange } from "../../notes/events.js";
import { createNotesStore } from "../../notes/store.js";
import { createReserved } from "./reserved.js";
import { createSection } from "./section.js";
import { appendBlocks } from "./test-notes.js";
import { makePages, type PagesHarness } from "./test-support.js";

let h: PagesHarness;
let store: ReturnType<typeof createNotesStore>;
let seen: NotesChange[];
let section: ReturnType<typeof createSection>;
let reserved: ReturnType<typeof createReserved>;

beforeEach(async () => {
	h = await makePages();
	h.project("p1", "garden-planner");
	h.project("p2", "recipe-site");
	store = createNotesStore(h.db, { clock: h.clock });
	const events = createNotesEvents();
	seen = [];
	events.subscribe((change) => seen.push(change));
	section = createSection({
		db: h.db,
		notes: { store, events },
		pages: h.pages,
	});
	reserved = createReserved(h.db);
});
afterEach(async () => {
	await h.cleanup();
});

const titles = () =>
	store
		.tree()
		.map((n) => n.title)
		.sort();
const get = (id: string) => {
	const node = store.get(id);
	if (!node) throw new Error("no such note");
	return node;
};
const ensured = () => {
	const ids = section.ensure();
	if (!ids) throw new Error("no section");
	return ids;
};
const add = (project: string, page: string | null | { newPage: string }) => {
	const fact = h.fact(project, `A fact of ${project} number ${h.now.value}`);
	return {
		type: "add" as const,
		page,
		project,
		text: `A paragraph of ${project}.`,
		links: [],
		facts: [fact.id],
		level: "owner" as const,
	};
};

describe("the section", () => {
	test("is nothing until a page is needed", () => {
		expect(section.ids()).toBeNull();
		expect(titles()).toEqual([]);
		expect(section.rules()).toBe("");
		expect(reserved.ids().size).toBe(0);
	});

	test("a second ensure makes nothing new", () => {
		const ids = ensured();
		expect(titles()).toEqual(
			["Memory", "Projects", MEMORY_RULES_TITLE, "Topics"].sort(),
		);
		expect(get(ids.projects).parentId).toBe(ids.root);
		expect(get(ids.topics).parentId).toBe(ids.root);
		expect(get(ids.rules)).toMatchObject({ parentId: ids.root, kind: "page" });
		expect(section.ensure()).toEqual(ids);
		expect(titles()).toHaveLength(4);
		expect(seen).toEqual([
			{ kind: "tree", ids: [ids.root, ids.projects, ids.topics, ids.rules] },
		]);
	});

	test("a renamed and moved Memory folder is still the section", () => {
		const ids = ensured();
		const other = store.create({
			parentId: null,
			kind: "folder",
			title: "Own",
		});
		store.rename(ids.root, "Brain");
		store.move(ids.root, other.id, 0);
		expect(section.ensure()).toEqual(ids);
		expect(reserved.holds(ids.rules)).toBe(true);
		expect(reserved.isRules(ids.rules)).toBe(true);
		expect(reserved.holds(other.id)).toBe(false);
		// the folder above holds it, without being part of it
		expect(reserved.within(other.id)).toBe(true);
	});

	test("everything below is in it, whatever it is called, and nothing beside it", () => {
		const ids = ensured();
		const inside = store.create({
			parentId: ids.topics,
			kind: "page",
			title: "Mine",
		});
		const outside = store.create({
			parentId: null,
			kind: "page",
			title: "Memory",
		});
		const rules = store.create({
			parentId: null,
			kind: "page",
			title: MEMORY_RULES_TITLE,
		});
		expect(reserved.holds(inside.id)).toBe(true);
		expect(reserved.holds(outside.id)).toBe(false);
		expect(reserved.isRules(rules.id)).toBe(false);
		expect(reserved.within(outside.id)).toBe(false);
	});

	test("a page or folder taken out of the Memory folder stays in the section", () => {
		const ids = ensured();
		store.move(ids.topics, null, 0);
		store.move(ids.rules, null, 0);
		section.apply([add("p1", null)], null);
		const page = h.pages.own("p1");
		store.move(page?.noteId as string, null, 0);
		for (const id of [ids.topics, ids.rules, page?.noteId as string])
			expect(reserved.holds(id)).toBe(true);
	});

	test("the rules are the text of the owner's note, found by id", () => {
		const ids = ensured();
		appendBlocks(store, ids.rules, [
			{ type: "p", children: [{ text: "Write short sentences." }] },
			{ type: "memory_paragraph", paragraph: "x", children: [{ text: "" }] },
		]);
		store.rename(ids.rules, "Style");
		store.create({
			parentId: ids.root,
			kind: "page",
			title: MEMORY_RULES_TITLE,
		});
		expect(section.rules()).toBe("Write short sentences.");
		store.trash(ids.rules);
		expect(section.rules()).toBe("");
		store.deleteForever(ids.rules);
		expect(ensured().rules).not.toBe(ids.rules);
		expect(section.rules()).toBe("");
	});

	test("in the trash, nothing is made in it", () => {
		const ids = ensured();
		store.trash(ids.root);
		expect(section.ensure()).toBeNull();
		expect(section.apply([add("p1", null)], null)).toEqual([]);
		expect(h.pages.rows()).toEqual([]);
	});
});

describe("pages", () => {
	test("a project's page is made with its first paragraph, named like the project", () => {
		const touched = section.apply([add("p1", null)], "run1");
		const page = h.pages.own("p1");
		expect(touched).toEqual([page?.id]);
		const node = get(page?.noteId as string);
		expect(node).toMatchObject({
			title: "garden-planner",
			parentId: section.ids()?.projects,
			kind: "page",
		});
		section.apply([add("p1", null)], "run1");
		expect(h.pages.rows()).toHaveLength(1);
		expect(h.pages.paragraphs({ page: page?.id })).toHaveLength(2);
	});

	test("a new topic page is made once, also when two paragraphs name it", () => {
		section.apply(
			[add("p1", { newPage: "Releases" }), add("p1", { newPage: "releases" })],
			"run1",
		);
		const [page] = h.pages.rows();
		expect(h.pages.rows()).toHaveLength(1);
		expect(page).toMatchObject({ kind: "topic", madeBy: "p1" });
		expect(get(page?.noteId as string)).toMatchObject({
			title: "Releases",
			parentId: section.ids()?.topics,
		});
		// a later run that was not told the title finds the page by its hash
		section.apply([add("p2", { newPage: "Releases" })], "run2");
		expect(h.pages.rows()).toHaveLength(1);
		expect(h.pages.paragraphs({ page: page?.id })).toHaveLength(3);
	});

	test("a page in the trash is not written, one deleted for good is not made again", () => {
		section.apply([add("p1", null)], null);
		const page = h.pages.own("p1");
		store.trash(page?.noteId as string);
		expect(section.apply([add("p1", null)], null)).toEqual([]);
		store.deleteForever(page?.noteId as string);
		expect(section.apply([add("p1", null)], null)).toEqual([]);
		expect(h.pages.rows()).toEqual([]);
		expect(h.pages.own("p1")?.goneAt).not.toBeNull();
		expect(titles()).not.toContain("garden-planner");
	});

	test("a title neod gave is changed, one the owner changed never", () => {
		section.apply([add("p1", { newPage: "Releases" })], null);
		const [page] = h.pages.rows();
		const rename = (title: string) =>
			section.apply(
				[{ type: "title", page: page?.id as string, project: "p1", title }],
				null,
			);
		rename("Releasing");
		expect(get(page?.noteId as string).title).toBe("Releasing");
		store.rename(page?.noteId as string, "Mine");
		rename("Shipping");
		expect(get(page?.noteId as string).title).toBe("Mine");
		// a project page is never renamed
		section.apply([add("p1", null)], null);
		const own = h.pages.own("p1");
		section.apply(
			[{ type: "title", page: own?.id as string, project: "p1", title: "X" }],
			null,
		);
		expect(get(own?.noteId as string).title).toBe("garden-planner");
	});

	test("is read with its title, paragraphs and open questions, and listed", () => {
		section.apply([add("p1", null), add("p2", null)], "run1");
		const page = h.pages.own("p1");
		const [paragraph] = h.pages.paragraphs({ page: page?.id });
		h.db
			.insert(memoryFlag)
			.values([
				{
					id: "flag1",
					pageId: page?.id as string,
					projectId: "p1",
					textHash: "abc",
					factId: paragraph?.facts[0] as string,
					foundAt: 5,
				},
				{
					id: "flag2",
					pageId: page?.id as string,
					projectId: "p1",
					textHash: "def",
					factId: paragraph?.facts[0] as string,
					foundAt: 5,
					rightAt: 6,
				},
			])
			.run();
		const read = section.read(page?.id as string);
		expect(read).toMatchObject({
			id: page?.id,
			noteId: page?.noteId,
			kind: "project",
			project: "p1",
			title: "garden-planner",
			removed: [],
			flags: [{ id: "flag1", textHash: "abc" }],
			version: 1,
		});
		expect(read?.paragraphs.map((p) => p.text)).toEqual(["A paragraph of p1."]);
		expect(section.read("none")).toBeNull();
		expect(section.list({}).map((p) => [p.title, p.paragraphs])).toEqual([
			["garden-planner", 1],
			["recipe-site", 1],
		]);
		expect(section.list({ project: "p2" })).toHaveLength(1);
		store.trash(page?.noteId as string);
		expect(section.list({})).toHaveLength(1);
	});

	test("says which paragraphs the owner took out of the note", () => {
		section.apply([add("p1", null)], "run");
		const [page] = h.pages.rows();
		const id = h.pages.paragraphs({})[0]?.id as string;
		// not in the note yet: nobody took it out
		expect(section.read(page?.id as string)?.removed).toEqual([]);
		h.pages.markInserted([id]);
		expect(section.read(page?.id as string)?.removed).toEqual([id]);
		appendBlocks(store, page?.noteId as string, [
			{ type: "p", from: id, children: [{ text: "mine now" }] },
		]);
		// made theirs, not taken out
		expect(section.read(page?.id as string)?.removed).toEqual([]);
	});

	test("an empty title gets one that says so", () => {
		h.project("p3", "\u0007");
		section.apply([add("p3", null), add("p1", { newPage: "\u0007" })], null);
		expect(titles()).toEqual(
			expect.arrayContaining(["Project", MEMORY_UNTITLED_TOPIC]),
		);
	});
});
