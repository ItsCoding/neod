import { MemoryPageSettings, memoryTextHash } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeAnthropic,
	type FakeTurn,
	startFakeAnthropic,
} from "../../../../../tests/support/fake-anthropic/server.js";
import { createUsage } from "../../assistant/usage.js";
import { memoryFlag, memoryProject } from "../../db/schema.js";
import { createNotesEvents } from "../../notes/events.js";
import { createNotesStore } from "../../notes/store.js";
import { createBatches } from "./batches.js";
import { createFlags, ownParagraphs } from "./check-mine.js";
import { createCurator } from "./curator.js";
import { mayWrite, mayWriteFrom } from "./input.js";
import { createSection } from "./section.js";
import { createDocEditor } from "./sync.js";
import { appendBlocks } from "./test-notes.js";
import { makePages, type PagesHarness } from "./test-support.js";
import { createWeekly } from "./weekly.js";

const HOUR = 3_600_000;
const DAY = Date.UTC(2026, 11, 25);

const p = (text: string, more: Record<string, unknown> = {}) => ({
	type: "p",
	...more,
	children: [{ text }],
});

describe("the owner's paragraphs of a page", () => {
	test("its text blocks that are not neod's, from twenty characters on", () => {
		const doc = [
			{ type: "memory_paragraph", paragraph: "x", children: [{ text: "" }] },
			p("too short"),
			{ type: "h2", children: [{ text: "A heading that is long enough" }] },
			p("The shed is painted green.", { from: "x" }),
			{
				type: "p",
				children: [
					{ text: "The door " },
					{ type: "a", url: "u", children: [{ text: "sticks badly" }] },
					{ text: " in winter." },
				],
			},
			{
				type: "code_block",
				children: [
					{ type: "code_line", children: [{ text: "a line of code, long" }] },
				],
			},
		];
		expect(ownParagraphs(doc).map((own) => own.text)).toEqual([
			"A heading that is long enough",
			"The shed is painted green.",
			"The door sticks badly in winter.",
		]);
		expect(ownParagraphs(doc)[1]?.hash).toBe(
			memoryTextHash("The shed is painted green."),
		);
	});
});

let h: PagesHarness;
let fake: FakeAnthropic;
let store: ReturnType<typeof createNotesStore>;
let section: ReturnType<typeof createSection>;
let flags: ReturnType<typeof createFlags>;
let settings: MemoryPageSettings;

beforeEach(async () => {
	h = await makePages();
	h.now.value = DAY + HOUR;
	fake = await startFakeAnthropic(0, { expectKey: "test-key" });
	store = createNotesStore(h.db, { clock: h.clock });
	flags = createFlags({
		db: h.db,
		clock: h.clock,
		facts: h.facts,
		pages: h.pages,
		store,
	});
	section = createSection({
		db: h.db,
		notes: { store, events: createNotesEvents() },
		pages: h.pages,
		flagged: flags.open,
	});
	settings = MemoryPageSettings.parse({ on: true });
});
afterEach(async () => {
	await fake.close();
	await h.cleanup();
});

const curator = () =>
	createCurator({
		db: h.db,
		clock: h.clock,
		batches: createBatches({
			apiKey: () => "test-key",
			baseURL: `${fake.url}/v1`,
		}),
		keyed: () => true,
		ready: () => true,
		settings: () => settings,
		usage: createUsage(h.db, h.clock),
		section,
		pages: h.pages,
		facts: h.facts,
		store,
		editor: createDocEditor({ store, live: () => undefined }),
		allowed: (project) => mayWrite(h.db, project),
		allowedFrom: (project, device) => mayWriteFrom(h.db, project, device),
		serverZone: "UTC",
	});

/** The owner's sentence, and what stands in the check's script to find its request. */
const MINE = "The zzmarker shed is painted green.";

const said = (body: unknown): FakeTurn => ({
	content: [{ type: "text", text: JSON.stringify(body) }],
	usage: { input_tokens: 100, output_tokens: 10 },
});
const nothingNew = said({ paragraphs: [], drop: [], titles: [] });
const disagrees = said({ found: [{ paragraph: 1, fact: 1 }] });

/** The check's answer first: the fake takes the first script that fits. */
function script(found: FakeTurn[] = [disagrees]) {
	fake.script(found, { match: "zzmarker" });
	fake.script([nothingNew, nothingNew, nothingNew], { match: "shed is now" });
}

/** A project with a page of the owner's words and one new fact. */
function shed(words = MINE) {
	h.project("p1", "garden-planner");
	const page = section.page({ kind: "project", project: "p1" });
	if (!page) throw new Error("no page");
	appendBlocks(store, page.noteId, [p(words)]);
	const fact = h.fact("p1", "The shed is now painted red.");
	return { page, fact };
}

/** One night: sent, then looked at. */
async function night() {
	const it = curator();
	await it.runNow();
	h.now.value += 5 * 60_000;
	await it.tick();
}

const sent = () => fake.batches.list().flatMap((batch) => batch.requests);
const kindOf = (params: unknown) =>
	JSON.stringify(params).includes('"found"') ? "check" : "write";
const sentOf = (kind: "check" | "write") =>
	sent()
		.filter((request) => kindOf(request.params) === kind)
		.map((request) => JSON.stringify(request.params));
const rows = () => h.db.select().from(memoryFlag).all();

describe("the check of the owner's paragraphs", () => {
	test("a disagreement is kept as a hash and a fact, and shown", async () => {
		const { page, fact } = shed();
		script();
		await night();
		expect(sentOf("check")).toHaveLength(1);
		expect(rows()).toMatchObject([
			{
				pageId: page.id,
				projectId: "p1",
				textHash: memoryTextHash(MINE),
				factId: fact.id,
			},
		]);
		expect(JSON.stringify(rows())).not.toMatch(/zzmarker|painted/);
		expect(section.read(page.id)?.flags).toMatchObject([{ fact: fact.id }]);
		expect(flags.all()).toHaveLength(1);
	});

	test("the owner's text is in no write request", async () => {
		shed();
		script();
		await night();
		expect(sentOf("write").length).toBeGreaterThan(0);
		for (const request of sentOf("write"))
			expect(request).not.toContain("zzmarker");
	});

	test("with the tick off no owner text is sent", async () => {
		shed();
		settings = MemoryPageSettings.parse({ on: true, checkMine: false });
		script();
		await night();
		expect(sent().length).toBeGreaterThan(0);
		expect(JSON.stringify(sent())).not.toContain("zzmarker");
		expect(rows()).toEqual([]);
	});

	test("without a new fact nothing of the owner's is sent again", async () => {
		shed();
		script([disagrees, disagrees]);
		await night();
		const before = sent().length;
		await night();
		expect(sent()).toHaveLength(before);
	});

	test("secrets leave the owner's text before it is sent", async () => {
		const key = `sk-ant-api03-${"a1B2c3D4".repeat(11)}AA`;
		shed(`The zzmarker key is ${key} for now.`);
		script();
		await night();
		expect(sentOf("check")).toHaveLength(1);
		expect(JSON.stringify(sent())).not.toContain(key);
	});

	test("a changed paragraph loses its flag", async () => {
		const { page } = shed();
		script();
		await night();
		createDocEditor({ store, live: () => undefined }).edit(
			page.noteId,
			(content) => content.delete(0, content.length),
		);
		appendBlocks(store, page.noteId, [p("The zzmarker shed is painted red.")]);
		expect(flags.open(page.id)).toEqual([]);
		flags.tidy();
		expect(rows()).toEqual([]);
	});

	test("a fact that is replaced, wrong or gone takes its flag", async () => {
		const { page, fact } = shed();
		script();
		await night();
		h.facts.markWrong([fact.id]);
		expect(flags.open(page.id)).toEqual([]);
		h.facts.restore(fact.id);
		expect(flags.open(page.id)).toHaveLength(1);
		h.facts.delete([fact.id]);
		flags.tidy();
		expect(rows()).toEqual([]);
	});

	test("'my sentence is right' is not asked again", async () => {
		const { page, fact } = shed();
		script([disagrees, disagrees]);
		await night();
		const [flag] = flags.open(page.id);
		expect(flags.right(flag?.id as string)).toBe(true);
		expect(flags.open(page.id)).toEqual([]);
		// the same fact is new again (pinned), and the answer names the same pair
		h.now.value += HOUR;
		h.facts.pin(fact.id, true);
		await night();
		expect(sentOf("check")).toHaveLength(2);
		expect(flags.open(page.id)).toEqual([]);
		flags.tidy();
		expect(rows()).toHaveLength(1);
		expect(flags.right("nothing")).toBe(false);
	});

	test("it stands in the list of things to look at, and dismissing it there is the same answer", async () => {
		const { page, fact } = shed();
		script();
		await night();
		const weekly = createWeekly({
			db: h.db,
			facts: h.facts,
			pages: h.pages,
			note: section.note,
			clock: h.clock,
			enabled: () => true,
			at: () => "02:00",
			flags,
		});
		const [item] = weekly.list();
		expect(item).toMatchObject({
			kind: "page-vs-own",
			page: { id: page.id, noteId: page.noteId },
			facts: [{ id: fact.id }],
			paragraph: null,
			textHash: memoryTextHash(MINE),
		});
		expect(weekly.dismiss(item?.id as string)).toBe(true);
		expect(weekly.list()).toEqual([]);
		expect(flags.all()).toEqual([]);
	});

	test("words on a topic page another project made stay home while that one is blocked", async () => {
		h.project("p1", "garden-planner");
		h.project("p2", "recipe-site");
		const topic = section.page({ kind: "topic", title: "Soil", madeBy: "p2" });
		if (!topic) throw new Error("no page");
		appendBlocks(store, topic.noteId, [p("The zzmarker soil is mostly clay.")]);
		const fact = h.fact("p1", "The shed is now painted red.");
		h.paragraph(topic.id, "p1", "Beds are raised.", [fact]);
		h.db
			.update(memoryProject)
			.set({ blocked: true })
			.where(eq(memoryProject.id, "p2"))
			.run();
		script();
		await night();
		expect(JSON.stringify(sent())).not.toContain("zzmarker");
	});

	test("nor while that one is kept to itself", async () => {
		h.project("p1", "garden-planner");
		h.project("p2", "recipe-site");
		const topic = section.page({ kind: "topic", title: "Soil", madeBy: "p2" });
		if (!topic) throw new Error("no page");
		appendBlocks(store, topic.noteId, [p("The zzmarker soil is mostly clay.")]);
		const fact = h.fact("p1", "The shed is now painted red.");
		h.paragraph(topic.id, "p1", "Beds are raised.", [fact]);
		h.db
			.update(memoryProject)
			.set({ apart: true })
			.where(eq(memoryProject.id, "p2"))
			.run();
		script();
		await night();
		expect(JSON.stringify(sent())).not.toContain("zzmarker");
	});

	test("a page in the trash is not sent", async () => {
		const { page } = shed();
		store.trash(page.noteId);
		script();
		await night();
		expect(JSON.stringify(sent())).not.toContain("zzmarker");
	});

	test("an answer with a number that was not sent flags nothing", async () => {
		shed();
		script([said({ found: [{ paragraph: 7, fact: 1 }] })]);
		await night();
		expect(rows()).toEqual([]);
		expect(curator().last()).toMatchObject({ state: "done" });
	});
});
