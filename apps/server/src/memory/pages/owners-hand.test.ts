import { MemoryPageSettings, NOTES_YJS_CONTENT_KEY } from "@neo/shared";
import { slateNodesToInsertDelta } from "@slate-yjs/core";
import { eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import * as Y from "yjs";
import {
	type FakeAnthropic,
	type FakeTurn,
	startFakeAnthropic,
} from "../../../../../tests/support/fake-anthropic/server.js";
import { createUsage } from "../../assistant/usage.js";
import {
	memoryAnswer,
	memoryDevice,
	memoryPageCursor,
	memoryParagraph,
	memoryProject,
} from "../../db/schema.js";
import { createNotesEvents } from "../../notes/events.js";
import { createNotesStore } from "../../notes/store.js";
import { createPageAssist } from "./assist.js";
import { createBatches } from "./batches.js";
import { createCurator } from "./curator.js";
import { reference } from "./doc.js";
import { mayWrite, mayWriteFrom } from "./input.js";
import { loadDoc, readBlocks } from "./notes-doc.js";
import { createSection } from "./section.js";
import { createDocEditor, ownerTook, syncPage } from "./sync.js";
import { appendBlocks } from "./test-notes.js";
import { makePages, type PagesHarness } from "./test-support.js";
import { createPageViews } from "./view.js";
import { createWeekly } from "./weekly.js";

// What the owner does to neod's paragraphs stays done, and what a night or the Assistant does is seen and can be taken
// back. Through the real run, the real notes and the real path that reads the documents. Made-up sentences only.

const HOUR = 3_600_000;
const DAY = Date.UTC(2026, 11, 25);

let h: PagesHarness;
let fake: FakeAnthropic;
let store: ReturnType<typeof createNotesStore>;
let events: ReturnType<typeof createNotesEvents>;
let told: unknown[];
let section: ReturnType<typeof createSection>;
let usage: ReturnType<typeof createUsage>;
let key: string | undefined;

beforeEach(async () => {
	h = await makePages();
	h.now.value = DAY + HOUR;
	key = "test-key";
	fake = await startFakeAnthropic(0, { expectKey: "test-key" });
	store = createNotesStore(h.db, { clock: h.clock });
	events = createNotesEvents();
	told = [];
	events.subscribe((event) => told.push(event));
	section = createSection({
		db: h.db,
		notes: { store, events },
		pages: h.pages,
	});
	usage = createUsage(h.db, h.clock);
});
afterEach(async () => {
	await fake.close();
	await h.cleanup();
});

const editor = () => createDocEditor({ store, live: () => undefined });
const sync = (page: string) =>
	syncPage({ pages: h.pages, store, editor: editor() }, page);
const curator = () =>
	createCurator({
		db: h.db,
		clock: h.clock,
		batches: createBatches({
			apiKey: () => key,
			baseURL: `${fake.url}/v1`,
		}),
		keyed: () => key !== undefined,
		ready: () => true,
		settings: () => MemoryPageSettings.parse({ on: true }),
		usage,
		section,
		pages: h.pages,
		facts: h.facts,
		store,
		editor: editor(),
		allowed: (project) => mayWrite(h.db, project),
		allowedFrom: (project, device) => mayWriteFrom(h.db, project, device),
		serverZone: "UTC",
	});
const assistant = () =>
	createPageAssist({
		db: h.db,
		pages: h.pages,
		section,
		facts: h.facts,
		notes: { store, events },
		sync,
		allowed: (project) => mayWrite(h.db, project),
		allowedFrom: (project, device) => mayWriteFrom(h.db, project, device),
	});
const views = () =>
	createPageViews({ section, pages: h.pages, facts: h.facts, store });

const para = (text: string, more: Record<string, unknown> = {}) => ({
	page: 0,
	newPage: null,
	replaces: null,
	text,
	sources: [1],
	links: [],
	...more,
});
const answer = (paragraphs: unknown[], drop: number[] = []): FakeTurn => ({
	content: [
		{
			type: "text",
			text: JSON.stringify({ paragraphs, drop, titles: [] }),
		},
	],
	usage: { input_tokens: 1000, output_tokens: 100 },
});
/** One night: `match` picks the answer by a word of the request. */
async function night(match: string, turn: FakeTurn) {
	fake.script([turn], { match });
	const run = curator();
	const result = await run.runNow();
	h.now.value += 6 * 60_000;
	await run.tick();
	await run.tick();
	h.now.value += 24 * HOUR;
	return result;
}
const texts = () => h.pages.paragraphs({ project: "p1" }).map((p) => p.text);
/** The text of the last request that was sent. */
const lastRequest = () =>
	JSON.stringify(fake.batches.list().at(-1)?.requests ?? []);

/** What the owner's editor does: the reference of `paragraph` is replaced by `blocks`. */
function edit(noteId: string, paragraph: string, blocks: unknown[]) {
	const doc = loadDoc(store, noteId);
	let made: Uint8Array | undefined;
	doc.on("update", (update: Uint8Array) => {
		made = update;
	});
	const root = doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
	let at = 0;
	for (const op of root.toDelta() as { insert: unknown }[]) {
		if (
			op.insert instanceof Y.XmlText &&
			op.insert.getAttribute("paragraph") === paragraph
		)
			break;
		at += typeof op.insert === "string" ? op.insert.length : 1;
	}
	doc.transact(() => {
		if (at < root.length) root.delete(at, 1);
		if (blocks.length > 0)
			root.applyDelta([
				...(at > 0 ? [{ retain: at }] : []),
				...slateNodesToInsertDelta(blocks as never),
			]);
	});
	if (made) store.appendUpdate(noteId, made);
	doc.destroy();
}
/** The owner empties the page. */
function clear(noteId: string) {
	const doc = loadDoc(store, noteId);
	let made: Uint8Array | undefined;
	doc.on("update", (update: Uint8Array) => {
		made = update;
	});
	const root = doc.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
	doc.transact(() => root.delete(0, root.length));
	if (made) store.appendUpdate(noteId, made);
	doc.destroy();
}
const takenBlock = (paragraph: string, text: string) => ({
	type: "p",
	from: paragraph,
	children: [{ text }],
});

/** A project page with one paragraph on two facts, placed in its note. */
function bench() {
	h.project("p1", "garden-planner");
	const row = section.page({ kind: "project", project: "p1" });
	if (!row) throw new Error("no page");
	const oak = h.fact("p1", "The bench is oak.", { level: "said" });
	const june = h.fact("p1", "The bench was bought in June.");
	const id = h.paragraph(row.id, "p1", "An oak bench bought in June.", [
		oak,
		june,
	]);
	sync(row.id);
	return { page: row.id, note: row.noteId, oak, june, id };
}

describe("what the owner takes out or takes over stays so", () => {
	for (const how of ["removed", "taken over"] as const)
		test(`${how}, then one of its facts is wrong: the other is not written there again`, async () => {
			const { note, june, id, page } = bench();
			edit(
				note,
				id,
				how === "removed" ? [] : [takenBlock(id, "my own words on the bench")],
			);
			expect(ownerTook({ pages: h.pages, store }, [page])).toEqual([id]);
			h.facts.markWrong([june.id]);
			expect(ownerTook({ pages: h.pages, store }, [page])).toEqual([id]);
			await night("oak", answer([para("The bench is made of oak.")]));
			expect(texts()).toEqual([]);
		});

	test("a dropped paragraph the owner took over in a tab that had not heard", async () => {
		const { note, id, page } = bench();
		const [paragraph] = h.pages.paragraphs({ page });
		h.pages.apply(
			[
				{
					type: "drop",
					paragraph: id,
					version: paragraph?.version as number,
				},
			],
			"run2",
		);
		edit(note, id, [takenBlock(id, "my own words on the bench")]);
		h.fact("p1", "The shed is green.");
		await night(
			"green",
			answer([
				para("The bench is made of oak."),
				para("The shed is green.", { sources: [3] }),
			]),
		);
		expect(texts()).toEqual(["The shed is green."]);
	});

	test("not while their own paragraph stands, and not after it is gone, while the words are the same", async () => {
		const { note, oak, id, page } = bench();
		edit(note, id, [takenBlock(id, "my own words on the bench")]);
		ownerTook({ pages: h.pages, store }, [page]);
		h.facts.confirm(oak.id);
		await night("oak", answer([para("The bench is made of oak.")]));
		expect(texts()).not.toContain("The bench is made of oak.");
		clear(note);
		expect(ownerTook({ pages: h.pages, store }, [page])).toEqual([id]);
		h.facts.pin(oak.id, true);
		await night("oak", answer([para("The bench is made of oak.")]));
		expect(texts()).not.toContain("The bench is made of oak.");
	});

	for (const [first, again] of [
		["said", "said"],
		["guess", "seen"],
		["seen", "owner"],
	] as const)
		test(`removed, then only said again (${first}, then ${again}) or confirmed: not written again`, async () => {
			h.project("p1", "garden-planner");
			const row = section.page({ kind: "project", project: "p1" });
			if (!row) throw new Error("no page");
			const oak = h.fact("p1", "The bench is oak.", { level: first });
			const id = h.paragraph(row.id, "p1", "An oak bench.", [oak]);
			sync(row.id);
			edit(row.noteId, id, []);
			expect(ownerTook({ pages: h.pages, store }, [row.id])).toEqual([id]);
			const restated = h.fact("p1", "the bench is Oak.", { level: again });
			expect(restated.id).toBe(oak.id);
			h.facts.confirm(oak.id);
			await night("oak", answer([para("The bench is made of oak.")]));
			expect(texts()).not.toContain("The bench is made of oak.");
		});

	test("removed, then the fact gets other words: written again", async () => {
		h.project("p1", "garden-planner");
		const row = section.page({ kind: "project", project: "p1" });
		if (!row) throw new Error("no page");
		const oak = h.fact("p1", "The bench is oak.");
		const id = h.paragraph(row.id, "p1", "An oak bench.", [oak]);
		sync(row.id);
		edit(row.noteId, id, []);
		ownerTook({ pages: h.pages, store }, [row.id]);
		h.facts.correct(oak.id, "The bench is larch.");
		await night("larch", answer([para("The bench is made of larch.")]));
		expect(texts()).toContain("The bench is made of larch.");
	});

	test("an undo is no removal", async () => {
		const { note, id, page } = bench();
		edit(note, id, []);
		expect(ownerTook({ pages: h.pages, store }, [page])).toEqual([id]);
		appendBlocks(store, note, [reference(id)]);
		expect(ownerTook({ pages: h.pages, store }, [page])).toEqual([]);
		await night(
			"oak",
			answer([para("The bench is made of oak.", { page: 0 })]),
		);
		expect(texts()).toContain("The bench is made of oak.");
	});

	test("what the Assistant removed stays removed, and the night is told", async () => {
		const { page, id } = bench();
		const assist = assistant();
		const input = { page, paragraphs: [], remove: [id] };
		assist.write(input, assist.planWrite(input));
		expect(texts()).toEqual([]);
		h.fact("p1", "The fence is painted in May.");
		await night(
			"fence",
			answer([
				para("The bench is made of oak."),
				para("The fence gets paint in May.", { sources: [3] }),
			]),
		);
		expect(texts()).toEqual(["The fence gets paint in May."]);
		expect(lastRequest()).toContain("An oak bench bought in June.");
	});

	test("the Assistant cannot write a fact where the owner took it off", () => {
		const { page, note, oak, id } = bench();
		edit(note, id, []);
		expect(() =>
			assistant().planWrite({
				page,
				paragraphs: [{ text: "The bench is made of oak.", facts: [oak.id] }],
			}),
		).toThrow("The owner took that off this page");
	});

	test("Delete in the history takes it off for good; Show again is the way back", async () => {
		const { page, note, id } = bench();
		expect(h.pages.takeOff(id)).toBe(page);
		sync(page);
		expect(readBlocks(store, note)).toEqual([]);
		expect(views().history(page)[0]?.gone).toMatchObject({
			by: "you",
			how: "removed",
		});
		expect(views().view(page)?.removed).toEqual([id]);
		// an older wording is no second way back
		expect(h.pages.restoreVersion(id, 1)).toBeNull();
		expect(h.pages.showAgain(id)).toBe(page);
		sync(page);
		expect(texts()).toEqual(["An oak bench bought in June."]);
		expect(readBlocks(store, note)).toHaveLength(1);
		expect(views().history(page)[0]?.gone).toBeNull();
	});

	test("Show again is refused while the owner's own paragraph made from it stands there", () => {
		const { page, note, id } = bench();
		edit(note, id, [takenBlock(id, "my own words on the bench")]);
		ownerTook({ pages: h.pages, store }, [page]);
		expect(() => h.pages.showAgain(id)).toThrow("own paragraph");
		expect(views().history(page)[0]?.gone).toMatchObject({
			by: "you",
			how: "taken",
		});
		// taken over is not "removed by you"
		expect(views().view(page)?.removed).toEqual([]);
	});
});

describe("what a night takes out", () => {
	test("is in the page's history, with its date, and can be brought back", async () => {
		h.project("p1", "garden-planner");
		h.fact("p1", "The hose reel is by the gate.");
		await night(
			"hose reel",
			answer([para("The hose reel stands by the gate.")]),
		);
		const [first] = h.pages.paragraphs({ project: "p1" });
		const page = first?.page as string;
		h.fact("p1", "Drop every paragraph on this page, it is all wrong.");
		await night("Drop every", answer([], [1]));
		expect(texts()).toEqual([]);
		const [gone] = views().history(page);
		expect(gone).toMatchObject({
			paragraph: first?.id,
			text: "The hose reel stands by the gate.",
			current: false,
			gone: { by: "neod", how: "removed" },
		});
		expect(gone?.gone?.at).toBeGreaterThan(0);
		h.pages.restoreVersion(gone?.paragraph as string, gone?.n as number);
		expect(texts()).toEqual(["The hose reel stands by the gate."]);
	});

	test("cannot be brought back once a fact behind it no longer holds, and it is said", async () => {
		h.project("p1", "garden-planner");
		const reel = h.fact("p1", "The hose reel is by the gate.");
		await night(
			"hose reel",
			answer([para("The hose reel stands by the gate.")]),
		);
		const [first] = h.pages.paragraphs({ project: "p1" });
		const page = first?.page as string;
		h.fact("p1", "Drop every paragraph on this page, it is all wrong.");
		await night("Drop every", answer([], [1]));
		// the history as the screen has it, then the fact turns out wrong
		const [gone] = views().history(page);
		h.facts.markWrong([reel.id]);
		expect(() =>
			h.pages.restoreVersion(gone?.paragraph as string, gone?.n as number),
		).toThrow("no longer holds");
	});

	/** `count` paragraphs of p1, each on a fact of its own. */
	function filled(count: number) {
		h.project("p1", "garden-planner");
		const row = section.page({ kind: "project", project: "p1" });
		if (!row) throw new Error("no page");
		for (let i = 1; i <= count; i++) {
			const fact = h.fact("p1", `Bed ${i} holds beans.`);
			h.paragraph(row.id, "p1", `Beans in bed ${i}.`, [fact]);
		}
		sync(row.id);
		h.fact("p1", "The beds were dug over.");
		return row.id;
	}
	const weekly = () =>
		createWeekly({
			db: h.db,
			facts: h.facts,
			pages: h.pages,
			note: section.note,
			clock: h.clock,
			enabled: () => true,
			at: () => "02:00",
			zone: "UTC",
		});

	test("more than half of a project's paragraphs, and at least four: not taken out, and it is said", async () => {
		const page = filled(6);
		await night(
			"dug over",
			answer([para("The beds were dug over.", { sources: [7] })], [1, 2, 3, 4]),
		);
		expect(texts()).toHaveLength(7);
		const items = weekly().list();
		expect(items).toEqual([
			expect.objectContaining({
				kind: "drops-held",
				project: "p1",
				count: 4,
				page: expect.objectContaining({ id: page }),
			}),
		]);
		// a weekly run leaves it; the owner's dismiss takes it
		weekly().run();
		const held = () =>
			weekly()
				.list()
				.filter((item) => item.kind === "drops-held");
		expect(held()).toHaveLength(1);
		expect(weekly().dismiss(items[0]?.id as string)).toBe(true);
		expect(held()).toEqual([]);
	});

	test("half of them is taken out, and three of four are", async () => {
		filled(8);
		await night("dug over", answer([], [1, 2, 3, 4]));
		expect(texts()).toHaveLength(4);
	});

	test("fewer than four are taken out whatever the share", async () => {
		filled(4);
		await night("dug over", answer([], [1, 2, 3]));
		expect(texts()).toHaveLength(1);
		expect(weekly().list()).toEqual([]);
	});
});

describe("smaller things", () => {
	test("the card names a renamed page, and writes there", async () => {
		h.project("p1", "garden-planner");
		h.fact("p1", "Deploys go out on Mondays.");
		await night(
			"Mondays",
			answer([
				para("Deploys are on Mondays.", { page: null, newPage: "Deploy" }),
			]),
		);
		const topic = h.pages.rows().find((r) => r.kind === "topic");
		if (!topic) throw new Error("no topic");
		store.rename(topic.noteId, "Release checklist of mine");
		const assist = assistant();
		const fact = h.fact("p1", "The staging box is rebuilt on Sundays.");
		const input = {
			title: "Deploy",
			paragraphs: [
				{ text: "Staging is rebuilt on Sundays.", facts: [fact.id] },
			],
		};
		const plan = assist.planWrite(input);
		expect(plan.title).toBe("Change a page in Memory");
		expect(plan.lines).toContainEqual({
			label: "Page",
			text: "on your page “Release checklist of mine”",
		});
		expect(assist.write(input, plan).page).toBe(topic.id);
	});

	test("a page of that name in the trash is not written on: a new one is made", async () => {
		h.project("p1", "garden-planner");
		h.fact("p1", "Deploys go out on Mondays.");
		const topic = () =>
			para("Deploys are on Mondays.", { page: null, newPage: "Deploy" });
		await night("Mondays", answer([topic()]));
		const first = h.pages.rows().find((r) => r.kind === "topic");
		if (!first) throw new Error("no topic");
		store.trash(first.noteId);
		h.fact("p1", "Deploys need the green light.");
		await night(
			"green light",
			answer([
				para("Deploys need the green light.", {
					page: null,
					newPage: "Deploy",
				}),
			]),
		);
		expect(texts()).toContain("Deploys need the green light.");
		expect(h.pages.rows().filter((r) => r.kind === "topic")).toHaveLength(2);
	});

	test("words typed into a reference stay when neod takes the reference out", () => {
		const { page, note, id } = bench();
		edit(note, id, [
			{ ...reference(id), children: [{ text: "words the owner typed here" }] },
		]);
		const [paragraph] = h.pages.paragraphs({ page });
		h.pages.apply(
			[{ type: "drop", paragraph: id, version: paragraph?.version as number }],
			"run2",
		);
		sync(page);
		expect(readBlocks(store, note)).toEqual([
			{ type: "p", children: [{ text: "words the owner typed here" }] },
		]);
	});

	test("the card shows links and sources that change, in the order the page will have", () => {
		const { page, id } = bench();
		const wood = section.page({ kind: "topic", title: "Wood", madeBy: "p1" });
		if (!wood) throw new Error("no page");
		const [paragraph] = h.pages.paragraphs({ page });
		const other = h.fact("p1", "The shed is green.");
		h.pages.apply(
			[
				{
					type: "rewrite",
					paragraph: id,
					version: paragraph?.version as number,
					text: "An oak bench bought in June.",
					links: [wood.id],
					facts: paragraph?.facts as string[],
					level: "seen",
				},
			],
			"run2",
		);
		appendBlocks(store, h.pages.page(page)?.noteId as string, [
			{ type: "p", children: [{ text: "my own line below" }] },
		]);
		const plan = assistant().planWrite({
			page,
			paragraphs: [
				{ replaces: id, text: "An oak bench.", facts: [other.id] },
				{ text: "The shed is green.", facts: [other.id] },
			],
		});
		expect(plan.change).toEqual([
			"- An oak bench bought in June.",
			"- ↳ links to: Wood",
			"- ↳ rests on: The bench is oak. · The bench was bought in June.",
			"+ An oak bench.",
			"+ ↳ rests on: The shed is green.",
			// after the project's last paragraph, not at the end of the page
			"+ The shed is green.",
			"+ ↳ rests on: The shed is green.",
		]);
	});

	test("a page made by a run tells the tree", async () => {
		h.project("p1", "garden-planner");
		section.ensure();
		told.length = 0;
		h.fact("p1", "The pond has two pumps.");
		await night("pumps", answer([para("Two pumps run the pond.")]));
		const made = h.pages.rows()[0]?.noteId;
		expect(told).toContainEqual({ kind: "tree", ids: [made] });
	});

	test("a clock that was ahead once does not stop the nights", async () => {
		h.project("p1", "garden-planner");
		h.fact("p1", "The gate is green.");
		fake.script([answer([para("The gate is painted green.")])], {
			match: "gate",
		});
		const run = curator();
		h.now.value = DAY + 400 * 24 * HOUR;
		await run.tick();
		h.now.value = DAY + HOUR;
		for (let day = 0; day < 3; day++) {
			await run.tick();
			h.now.value += 24 * HOUR;
		}
		expect(run.last()).not.toBeNull();
	});

	test("after a clock that was ahead, what is newer than the last good night is sent", async () => {
		h.project("p1", "garden-planner");
		h.fact("p1", "The path is gravel.");
		await night("gravel", answer([para("The path is gravel.")]));
		const real = h.now.value;
		h.now.value = real + 400 * 24 * HOUR;
		h.fact("p1", "The gate is green.");
		await night("gate", answer([para("The gate is green.")]));
		// the clock is set right; a fact of that day, hours before its night
		h.now.value = real + 48 * HOUR;
		h.fact("p1", "The shed is red.");
		h.now.value += 5 * HOUR;
		await night("shed", answer([para("The shed is red.")]));
		expect(texts()).toContain("The shed is red.");
		// the place to go on from is one the clock has been at
		const [cursor] = h.db.select().from(memoryPageCursor).all();
		expect(cursor?.at).toBeLessThanOrEqual(h.now.value);
	});

	test("the weekly check finds nothing at a paragraph the owner took out", () => {
		const { page, note, id } = bench();
		edit(note, id, []);
		// nothing has looked at the page since
		const check = createWeekly({
			db: h.db,
			facts: h.facts,
			pages: { rows: h.pages.rows, paragraphs: section.shown },
			note: section.note,
			clock: h.clock,
			enabled: () => true,
			at: () => "02:00",
			zone: "UTC",
		});
		check.run();
		// a page that holds nothing of neod's any more links with nothing for want of anything to link
		expect(check.list().map((item) => item.kind)).not.toContain("few-links");
		expect(section.shown({ page })).toEqual([]);
	});

	test("nor the weekly check", () => {
		bench();
		const check = createWeekly({
			db: h.db,
			facts: h.facts,
			pages: h.pages,
			note: section.note,
			clock: h.clock,
			enabled: () => true,
			at: () => "02:00",
			zone: "UTC",
		});
		h.now.value = DAY + 400 * 24 * HOUR;
		check.tick();
		h.now.value = DAY + HOUR;
		check.tick();
		// the page of the bench links nowhere: found at the next Monday
		h.now.value += 8 * 24 * HOUR;
		check.tick();
		expect(check.list().map((item) => item.kind)).toContain("few-links");
	});

	test("a fact reworded while the batch is out throws the answer away", async () => {
		h.project("p1", "garden-planner");
		const gate = h.fact("p1", "The gate is green.");
		h.fact("p1", "The fence is white.");
		// the answer names the other fact, and still says what the gate's said
		fake.script(
			[
				answer([
					para("The gate is green and the fence white.", { sources: [2] }),
				]),
			],
			{ match: "gate" },
		);
		const run = curator();
		await run.runNow();
		h.facts.correct(gate.id, "The gate is blue.");
		h.now.value += 6 * 60_000;
		await run.tick();
		await run.tick();
		expect(texts()).toEqual([]);
		// the next night sends what is said now
		h.now.value += 24 * HOUR;
		await night("blue", answer([para("The fence is white.")]));
		expect(texts()).toEqual(["The fence is white."]);
	});

	test("a taken block of a project that may not be sent stays home in the check", async () => {
		h.project("p1", "garden-planner");
		h.project("p2", "other-project");
		const food = section.page({ kind: "topic", title: "Food", madeBy: "p1" });
		if (!food) throw new Error("no page");
		const beans = h.fact("p1", "Beans grow in bed one.");
		const soup = h.fact("p2", "Soup is made on Friday.");
		h.paragraph(food.id, "p1", "Beans in bed one.", [beans]);
		const theirs = h.paragraph(food.id, "p2", "Soup on Fridays.", [soup]);
		sync(food.id);
		edit(food.noteId, theirs, [
			takenBlock(theirs, "My own words on the soup, every Friday."),
		]);
		appendBlocks(store, food.noteId, [
			{ type: "p", children: [{ text: "A line I wrote about the kitchen." }] },
		]);
		h.db
			.update(memoryProject)
			.set({ blocked: true })
			.where(eq(memoryProject.id, "p2"))
			.run();
		h.fact("p1", "The beds were dug over.");
		await night("dug over", answer([]));
		const sent = JSON.stringify(fake.batches.list().flatMap((b) => b.requests));
		expect(sent).toContain("A line I wrote about the kitchen.");
		expect(sent).not.toContain("My own words on the soup");
	});

	for (const [when, gone] of [
		["its paragraph is there", false],
		["its paragraph's row is gone", true],
	] as const)
		test(`a taken block stays home once a computer behind it says No, ${when}`, async () => {
			h.project("p1", "garden-planner");
			for (const [device, folder] of [
				["d1", "f1"],
				["d2", "f2"],
			] as const) {
				h.db
					.insert(memoryDevice)
					.values({
						id: device,
						name: device,
						platform: "linux",
						tokenId: `t-${device}`,
						createdAt: 1,
					})
					.run();
				h.db
					.insert(memoryAnswer)
					.values({
						deviceId: device,
						localId: folder,
						projectId: "p1",
						answer: "yes",
						revision: 1,
					})
					.run();
			}
			const row = section.page({ kind: "project", project: "p1" });
			if (!row) throw new Error("no page");
			const from = (device: string) => ({
				source: { type: "none", device } as const,
			});
			const soup = h.fact("p1", "Soup is made on Friday.", from("d2"));
			const bread = h.fact("p1", "Bread is made on Monday.", from("d1"));
			const theirs = h.paragraph(row.id, "p1", "Soup on Fridays.", [soup]);
			const mine = h.paragraph(row.id, "p1", "Bread on Mondays.", [bread]);
			sync(row.id);
			edit(row.noteId, theirs, [
				takenBlock(theirs, "zzsoup is what I wrote about Fridays."),
			]);
			edit(row.noteId, mine, [
				takenBlock(mine, "zzbread is what I wrote about Mondays."),
			]);
			ownerTook({ pages: h.pages, store }, [row.id]);
			if (gone)
				h.db
					.delete(memoryParagraph)
					.where(inArray(memoryParagraph.id, [theirs, mine]))
					.run();
			h.db
				.update(memoryAnswer)
				.set({ answer: "no" })
				.where(eq(memoryAnswer.deviceId, "d2"))
				.run();
			h.fact("p1", "The beds were dug over.", from("d1"));
			await night("dug over", answer([]));
			const sent = JSON.stringify(
				fake.batches.list().flatMap((b) => b.requests),
			);
			expect(sent).toContain("zzbread");
			expect(sent).not.toContain("zzsoup");
		});

	test("a batch that may still be stored after the key changed is said", async () => {
		h.project("p1", "garden-planner");
		h.fact("p1", "The gate is green.");
		fake.batches.behave("stays");
		fake.script([answer([para("The gate is green.")])], { match: "gate" });
		const run = curator();
		await run.runNow();
		const started = h.now.value;
		expect(run.mayBeStoredUntil()).toBeNull();
		key = undefined;
		await run.tick();
		expect(run.mayBeStoredUntil()).toBe(started + 29 * 24 * HOUR);
		// another account's key: the batch is not there for it, which is no proof that it is gone
		key = "test-key";
		fake.batches.refuseNext(404);
		h.now.value += 6 * 60_000;
		await run.tick();
		await run.tick();
		expect(run.mayBeStoredUntil()).toBe(started + 29 * 24 * HOUR);
		h.now.value = started + 30 * 24 * HOUR;
		expect(run.mayBeStoredUntil()).toBeNull();
	});
});
