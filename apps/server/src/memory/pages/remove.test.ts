import { MEMORY_UNTITLED_TOPIC } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	memoryMapPlace,
	memoryPage,
	memoryPageCursor,
	memoryParagraph,
	memoryProject,
	memoryRun,
	memoryRunRequest,
	memoryRunSource,
} from "../../db/schema.js";
import { createNotesEvents } from "../../notes/events.js";
import type { NotesFilesService } from "../../notes/status.js";
import { createNotesStore } from "../../notes/store.js";
import { canonicalContent, createNoteVersions } from "../../notes/versions.js";
import type { Decision } from "../decisions.js";
import { reference, referencesIn } from "./doc.js";
import { readBlocks } from "./notes-doc.js";
import { createPageRemoval } from "./remove.js";
import { createSection } from "./section.js";
import { createDocEditor, syncPage } from "./sync.js";
import { appendBlocks } from "./test-notes.js";
import { makePages, type PagesHarness } from "./test-support.js";

let h: PagesHarness;
let store: ReturnType<typeof createNotesStore>;
let section: ReturnType<typeof createSection>;
let versions: ReturnType<typeof createNoteVersions>;
let removal: ReturnType<typeof createPageRemoval>;
let list: Decision[];
let without: string[][];
let logged: string[];

beforeEach(async () => {
	logged = [];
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
	versions = createNoteVersions({ db: h.db, clock: h.clock });
	list = [];
	without = [];
	removal = createPageRemoval({
		db: h.db,
		pages: h.pages,
		notes: {
			store,
			events,
			// a storage for attachments, so that deleting a note takes a moment as on a server
			files: {
				attachments: {
					activeUploads: () => 0,
					purgeNote: async () => {},
				},
			} as unknown as NotesFilesService,
		},
		editor: createDocEditor({ store, live: () => undefined }),
		curator: {
			without: async (projects) => void without.push(projects),
		},
		keys: h.pageKeys,
		decisions: {
			read: () => ({ decisions: list, damaged: false, missing: false }),
		},
		clock: h.clock,
		log: (message) => void logged.push(message),
	});
});
afterEach(async () => {
	await h.cleanup();
});

const p = (text: string, more: Record<string, unknown> = {}) => ({
	type: "p",
	...more,
	children: [{ text }],
});

const projectPage = (project: string) => {
	const page = section.page({ kind: "project", project });
	if (!page) throw new Error("no page");
	return page;
};
const topicPage = (title: string, project: string) => {
	const page = section.page({ kind: "topic", title, madeBy: project });
	if (!page) throw new Error("no page");
	return page;
};
/** A paragraph with its reference in the note. */
const write = (
	page: { id: string },
	project: string,
	text: string,
	fact = h.fact(project, `${text} (the fact)`),
) => {
	const id = h.paragraph(page.id, project, text, [fact]);
	syncPage(
		{
			pages: h.pages,
			store,
			editor: createDocEditor({ store, live: () => undefined }),
		},
		page.id,
	);
	return id;
};
const blocks = (page: { noteId: string }) => readBlocks(store, page.noteId);
const node = (page: { noteId: string }) => store.get(page.noteId);
const rows = () => h.db.select().from(memoryParagraph).all();
/** The deletion as `memory/remove.ts` does it: noted, the rows gone, the listeners told. */
const forget = async (
	project: string,
	choice: { keepMine?: boolean; takenToo?: boolean } = {},
) => {
	list.push(...removal.records([project], choice));
	list.push({ kind: "project", id: project, at: h.clock() });
	await removal.remove([project]);
	h.db.delete(memoryProject).where(eq(memoryProject.id, project)).run();
};

describe("forgetting a project", () => {
	test("says what would go", () => {
		const own = projectPage("p1");
		write(own, "p1", "It plans beds.");
		appendBlocks(store, own.noteId, [p("my own note")]);
		const topic = topicPage("Backups", "p2");
		write(topic, "p2", "Copied nightly.");
		const mine = write(topic, "p1", "Also here.");
		appendBlocks(store, topic.noteId, [p("taken", { from: mine })]);
		expect(removal.size(["p1"])).toEqual({
			paragraphs: 2,
			pages: 2,
			mine: 1,
			taken: 1,
		});
	});

	test("paragraphs go with their versions and references; other projects and the owner's words stay", async () => {
		const topic = topicPage("Backups", "p2");
		const theirs = write(topic, "p2", "Copied nightly.");
		const goes = write(topic, "p1", "Beds are saved too.");
		appendBlocks(store, topic.noteId, [p("my own words")]);
		await forget("p1");
		expect(rows().map((r) => r.id)).toEqual([theirs]);
		expect(blocks(topic)).toEqual([reference(theirs), p("my own words")]);
		expect(rows().map((r) => r.id)).not.toContain(goes);
		expect(without).toEqual([["p1"]]);
		expect(h.pageKeys.get("p1")).toBeNull();
		expect(h.pageKeys.get("p2")).not.toBeNull();
	});

	test("the project's page becomes the owner's note with exactly their blocks", async () => {
		const own = projectPage("p1");
		write(own, "p1", "It plans beds.");
		appendBlocks(store, own.noteId, [p("my own note")]);
		await forget("p1");
		expect(node(own)).toMatchObject({
			title: "Notes on garden-planner",
			parentId: null,
			trashedAt: null,
		});
		expect(blocks(own)).toEqual([p("my own note")]);
		expect(h.db.select().from(memoryPage).all()).toEqual([]);
	});

	test("a title the owner gave stays theirs", async () => {
		const own = projectPage("p1");
		write(own, "p1", "It plans beds.");
		appendBlocks(store, own.noteId, [p("my own note")]);
		store.rename(own.noteId, "The garden");
		await forget("p1");
		expect(node(own)?.title).toBe("The garden");
	});

	test("a title of the owner's alone is their word: the page is kept and counted", async () => {
		const own = projectPage("p1");
		write(own, "p1", "It plans beds.");
		store.rename(own.noteId, "Where the beans go");
		expect(removal.size(["p1"]).mine).toBe(1);
		await forget("p1");
		expect(node(own)).toMatchObject({
			title: "Where the beans go",
			parentId: null,
			trashedAt: null,
		});
	});

	test.each([
		["with nothing of the owner's on it", undefined, undefined],
		["when the owner does not keep their words", "my own note", false],
	])(
		"the project's page is deleted for good %s",
		async (_, words, keepMine) => {
			const own = projectPage("p1");
			write(own, "p1", "It plans beds.");
			if (words) appendBlocks(store, own.noteId, [p(words)]);
			await forget("p1", { keepMine });
			expect(node(own)).toBeUndefined();
			expect(h.db.select().from(memoryPage).all()).toEqual([]);
		},
	);

	test("a topic page of nothing else goes; one with neod's title of it is untitled", async () => {
		const gone = topicPage("Seed list", "p1");
		write(gone, "p1", "Kept in a file.");
		const shared = topicPage("Garden sensors", "p1");
		write(shared, "p1", "Read hourly.");
		write(shared, "p2", "Also read here.");
		await forget("p1");
		expect(node(gone)).toBeUndefined();
		expect(node(shared)?.title).toBe(MEMORY_UNTITLED_TOPIC);
	});

	test("one that stays in the trash loses neod's title of it too", async () => {
		const shared = topicPage("Garden sensors", "p1");
		write(shared, "p1", "Read hourly.");
		write(shared, "p2", "Also read here.");
		store.trash(shared.noteId);
		await forget("p1");
		expect(node(shared)?.title).toBe(MEMORY_UNTITLED_TOPIC);
		expect(node(shared)?.trashedAt).not.toBeNull();
	});

	test("taken paragraphs stay, unless the owner deletes them too; then out of the versions as well", async () => {
		const run = async (takenToo: boolean) => {
			const project = takenToo ? "p2" : "p1";
			const other = topicPage(`Shared ${project}`, project);
			const id = write(other, project, "Original sentence.");
			appendBlocks(store, other.noteId, [
				p("edited zzmarker", { from: id }),
				p("plain"),
			]);
			versions.save({
				noteId: other.noteId,
				at: h.clock(),
				device: "",
				reason: "edit",
				name: "before",
				json: canonicalContent(blocks(other)),
			});
			const [old] = versions.list(other.noteId);
			await forget(project, { takenToo });
			return { other, old };
		};
		const kept = await run(false);
		expect(JSON.stringify(blocks(kept.other))).toContain("edited zzmarker");

		const cleaned = await run(true);
		expect(blocks(cleaned.other)).toEqual([p("plain")]);
		const [version] = versions.list(cleaned.other.noteId);
		expect(version?.id).not.toBe(cleaned.old?.id);
		expect(version?.name).toBe("before");
		expect(
			JSON.stringify(versions.content(version?.id as string)),
		).not.toContain("zzmarker");
		// no update keeps the words either
		expect(
			h.db.$client
				.prepare("select count(*) from note_update where note_id = ?")
				.pluck()
				.get(cleaned.other.noteId),
		).toBe(0);
	});

	test("the run's sources, the cursor and the map places go; a request out keeps only its id", async () => {
		const own = projectPage("p1");
		h.db
			.insert(memoryRun)
			.values({ id: "r", state: "waiting", startedAt: 1 })
			.run();
		h.db
			.insert(memoryRunRequest)
			.values({
				customId: "c",
				runId: "r",
				kind: "write",
				projectId: "p1",
				pageId: own.id,
				model: "claude-haiku-5-5",
				worstMicros: 7,
				cursorAt: 1,
				cursorFact: "f",
			})
			.run();
		h.db
			.insert(memoryRunSource)
			.values({ customId: "c", kind: "fact", n: 1, ref: "f" })
			.run();
		h.db
			.insert(memoryPageCursor)
			.values({ projectId: "p1", at: 1, factId: "f" })
			.run();
		h.db
			.insert(memoryMapPlace)
			.values({ kind: "page", ref: own.id, x: 1, y: 1 })
			.run();
		await forget("p1");
		expect(h.db.select().from(memoryRunRequest).get()).toMatchObject({
			customId: "c",
			projectId: null,
			pageId: null,
			cursorFact: null,
			worstMicros: 7,
		});
		expect(h.db.select().from(memoryRunSource).all()).toEqual([]);
		expect(h.db.select().from(memoryPageCursor).all()).toEqual([]);
		expect(h.db.select().from(memoryMapPlace).all()).toEqual([]);
	});

	test("again does nothing more, and what comes after it is not its business", async () => {
		const own = projectPage("p1");
		write(own, "p1", "It plans beds.");
		await forget("p1");
		await removal.remove(["p1"]);
		await removal.replay();
		// the data deleted and the project still there: it collects anew
		h.project("p3", "new-one");
		list.push(...removal.records(["p3"], {}));
		await removal.remove(["p3"]);
		h.now.value += 1;
		const next = projectPage("p3");
		const id = write(next, "p3", "Collected after.");
		await removal.replay();
		expect(rows().map((r) => r.id)).toEqual([id]);
		expect(referencesIn(blocks(next))).toEqual([id]);
	});

	test("the listener and the minute's replay at once do it once, one after the other", async () => {
		const own = projectPage("p1");
		write(own, "p1", "It plans beds.");
		list.push(...removal.records(["p1"], {}));
		await Promise.all([removal.remove(["p1"]), removal.replay()]);
		expect(logged).toEqual([]);
		expect(node(own)).toBeUndefined();
	});

	test("cut off half way, it is finished at the next start", async () => {
		const own = projectPage("p1");
		write(own, "p1", "It plans beds.");
		list.push(...removal.records(["p1"], {}));
		// nothing was carried out yet
		await removal.replay();
		expect(rows()).toEqual([]);
		expect(node(own)).toBeUndefined();
	});

	test("after a restore that already lost the rows, an emptied topic page still goes", async () => {
		// made by p2's run; only p1 has a paragraph left on it
		const topic = topicPage("Backups", "p2");
		write(topic, "p1", "Beds are saved too.");
		list.push(...removal.records(["p1"], {}));
		h.db.delete(memoryProject).where(eq(memoryProject.id, "p1")).run();
		await removal.replay();
		expect(node(topic)).toBeUndefined();
	});

	// the paragraph's row goes with its last fact, long before the project: the block still says where it came from
	test("delete them too: also a block whose own paragraph had vanished before", async () => {
		const topic = topicPage("Backups", "p2");
		const fact = h.fact("p1", "The one fact.");
		const id = write(topic, "p1", "Original sentence.", fact);
		appendBlocks(store, topic.noteId, [
			p("edited zzmarker", { from: id }),
			p("plain"),
		]);
		h.facts.delete([fact.id]);
		removal.reconcile([fact.id]);
		await new Promise((done) => setImmediate(done));
		expect(rows()).toEqual([]);
		expect(removal.size(["p1"])).toMatchObject({ paragraphs: 0, taken: 1 });
		await forget("p1", { takenToo: true });
		expect(blocks(topic)).toEqual([p("plain")]);
	});

	test("a block of a vanished paragraph stays where the owner did not tick the box", async () => {
		const topic = topicPage("Backups", "p2");
		const fact = h.fact("p1", "The one fact.");
		const id = write(topic, "p1", "Original sentence.", fact);
		appendBlocks(store, topic.noteId, [p("edited zzmarker", { from: id })]);
		h.facts.delete([fact.id]);
		removal.reconcile([fact.id]);
		await new Promise((done) => setImmediate(done));
		await forget("p1");
		expect(JSON.stringify(blocks(topic))).toContain("zzmarker");
	});

	test("delete them too: also what only a kept version still has, after a restore", async () => {
		const topic = topicPage("Backups", "p2");
		const id = write(topic, "p1", "Original sentence.");
		versions.save({
			noteId: topic.noteId,
			at: h.clock(),
			device: "",
			reason: "edit",
			name: "before",
			json: canonicalContent([p("edited zzmarker", { from: id })]),
		});
		// the owner took that block out again, so no page shows it when the deletion is noted
		list.push(...removal.records(["p1"], { takenToo: true }));
		h.db.delete(memoryProject).where(eq(memoryProject.id, "p1")).run();
		await removal.replay();
		for (const version of versions.list(topic.noteId))
			expect(JSON.stringify(versions.content(version.id))).not.toContain(
				"zzmarker",
			);
	});

	test("with no choice noted, the owner's text is kept", async () => {
		const own = projectPage("p1");
		write(own, "p1", "It plans beds.");
		appendBlocks(store, own.noteId, [p("my own note")]);
		await removal.remove(["p1"]);
		expect(node(own)?.title).toBe("Notes on garden-planner");
	});
});

describe("a fact that goes", () => {
	test("takes its paragraph's text and reference with it; an empty topic page goes", async () => {
		const own = projectPage("p1");
		const fact = h.fact("p1", "The one fact.");
		write(own, "p1", "Rests on it.", fact);
		const stays = write(own, "p1", "Rests on another.");
		const topic = topicPage("Seed list", "p1");
		write(topic, "p1", "Also on it.", fact);
		h.facts.delete([fact.id]);
		removal.reconcile([fact.id]);
		await new Promise((done) => setImmediate(done));
		expect(rows().map((r) => r.id)).toEqual([stays]);
		expect(blocks(own)).toEqual([reference(stays)]);
		expect(node(topic)).toBeUndefined();
	});

	/** A topic page on one fact, and that fact deleted: by the keep time, by computer or with its conversation. */
	async function emptied(
		title: string,
		then: (topic: { id: string; noteId: string }) => void,
	) {
		const topic = topicPage(title, "p1");
		const fact = h.fact("p1", "The one fact.");
		write(topic, "p1", "Rests on it.", fact);
		then(topic);
		h.facts.delete([fact.id]);
		removal.reconcile([fact.id]);
		await new Promise((done) => setImmediate(done));
		return topic;
	}

	for (const where of ["in Notes", "in the trash"])
		test(`a topic page ${where} that only the owner's words keep loses the title neod gave it`, async () => {
			const topic = await emptied("Seed list", (page) => {
				appendBlocks(store, page.noteId, [p("my own words")]);
				if (where === "in the trash") store.trash(page.noteId);
			});
			expect(node(topic)?.title).toBe(MEMORY_UNTITLED_TOPIC);
			expect(node(topic)?.trashedAt === null).toBe(where === "in Notes");
			expect(blocks(topic)).toContainEqual(p("my own words"));
		});

	test("a title the owner gave such a page stays", async () => {
		const topic = await emptied("Seed list", (page) =>
			store.rename(page.noteId, "My seeds"),
		);
		expect(node(topic)?.title).toBe("My seeds");
	});

	test("a topic page that still holds something of another source keeps its title", async () => {
		const topic = await emptied("Seed list", (page) => {
			write(page, "p2", "From another project.");
		});
		expect(node(topic)?.title).toBe("Seed list");
	});
});
