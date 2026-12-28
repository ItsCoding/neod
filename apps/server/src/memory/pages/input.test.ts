import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	memoryAnswer,
	memoryDevice,
	memoryParagraph,
	memoryProject,
} from "../../db/schema.js";
import { installed } from "../installation.js";
import { acceptWrite } from "./accept.js";
import {
	type CollectDeps,
	type Cursor,
	collectWrite,
	isApart,
	mayWrite,
	mayWriteFrom,
} from "./input.js";
import { writeRequest } from "./prompt.js";
import type { ParagraphChange } from "./store.js";
import { makePages, type PagesHarness } from "./test-support.js";

let h: PagesHarness;
/** The notes by id; a note that is not here is in the trash or deleted. */
let notes: Map<string, string>;
let rules: string;
beforeEach(async () => {
	h = await makePages();
	h.project("p1");
	h.project("p2", "other-project");
	notes = new Map();
	rules = "";
});
afterEach(async () => {
	await h.cleanup();
});

/** Projects a deletion is noted for. */
let going: Set<string>;
beforeEach(() => {
	going = new Set();
});

const deps = (): CollectDeps => ({
	allowed: (project) => !going.has(project) && mayWrite(h.db, project),
	allowedFrom: (project, device) => mayWriteFrom(h.db, project, device),
	apart: (project) => isApart(h.db, project),
	facts: h.facts,
	pages: h.pages,
	note: (id) => {
		const title = notes.get(id);
		return title === undefined ? null : { title };
	},
	rules: () => rules,
});
const own = (project: string, title = project) => {
	const page = h.own(project);
	notes.set(page.noteId, title);
	return page;
};
const topic = (id: string, title: string, madeBy: string) => {
	const page = h.topic(id, title, madeBy);
	notes.set(page.noteId, title);
	return page;
};
const collect = (cursor: Cursor | null = null, took: string[] = []) =>
	collectWrite(deps(), "p1", cursor, took);
const must = (cursor: Cursor | null = null, took: string[] = []) => {
	const found = collect(cursor, took);
	if (!found) throw new Error("nothing was collected");
	return found;
};
const sent = () => must().input.facts.map((f) => f.text);
/** What a computer said about a folder of `project`. */
const answered = (
	device: string,
	answer: "yes" | "facts" | "no" | "later",
	project = "p1",
	folder = `l-${device}-${project}`,
) => {
	h.db
		.insert(memoryDevice)
		.values({
			id: device,
			name: device,
			platform: "linux",
			tokenId: `t-${device}`,
			createdAt: 1,
		})
		.onConflictDoNothing()
		.run();
	h.db
		.insert(memoryAnswer)
		.values({
			deviceId: device,
			localId: folder,
			projectId: project,
			answer,
			revision: 1,
		})
		.run();
};
const from = (device: string, text: string) =>
	h.fact("p1", text, { source: { type: "none", device } });

describe("what a request holds", () => {
	test("nothing new, nothing sent", () => {
		expect(collect()).toBeNull();
		h.fact("p1", "The pond is filled in May");
		const { next } = must();
		expect(collect(next)).toBeNull();
	});

	test("the new facts with their kind, label, state and day", () => {
		const page = own("p1", "garden-planner");
		const fact = h.fact("p1", "The pond is filled in May", {
			happenedAt: Date.UTC(2026, 4, 3, 23, 30),
		});
		const { input, next } = must();
		expect(input).toEqual({
			facts: [
				{
					n: 1,
					id: fact.id,
					kind: "decision",
					level: "owner",
					state: "current",
					text: "The pond is filled in May",
					date: "2026-05-03",
				},
			],
			paragraphs: [],
			removed: [],
			pages: [{ n: 0, id: page.id, title: "garden-planner", renamable: false }],
			rules: "",
			forget: [],
			again: [],
		});
		expect(next).toEqual({ at: h.now.value, fact: fact.id });
	});

	test("a day is named where the owner is", () => {
		h.fact("p1", "Late", { happenedAt: Date.UTC(2026, 4, 3, 23, 30) });
		const found = collectWrite(
			{ ...deps(), zone: "Europe/Berlin" },
			"p1",
			null,
			[],
		);
		expect(found?.input.facts[0]?.date).toBe("2026-05-04");
	});

	test("a project without a page yet has page 0 to be made", () => {
		h.fact("p1", "The pond is filled in May");
		expect(must().input.pages).toEqual([
			{ n: 0, id: null, title: null, renamable: false },
		]);
	});

	test("only facts of this project and their paragraphs are in the request", () => {
		const mine = own("p1");
		const other = own("p2");
		const shared = topic("t", "Releases", "p2");
		const a = h.fact("p1", "Our pond fact");
		const b = h.fact("p2", "zzother fact");
		h.fact("p1", "zzno project", { project: null });
		h.paragraph(mine.id, "p1", "Our paragraph.", [a]);
		h.paragraph(other.id, "p2", "zzother paragraph.", [b]);
		h.paragraph(shared.id, "p2", "zzother on the topic.", [b]);
		const { input } = must();
		expect(input.paragraphs.map((p) => [p.n, p.page, p.text])).toEqual([
			[1, 0, "Our paragraph."],
		]);
		expect(input.facts.map((f) => f.text)).toEqual(["Our pond fact"]);
		// the other project's page is not one to write on
		expect(input.pages.map((p) => p.id)).toEqual([mine.id, shared.id]);
		expect(JSON.stringify(input)).not.toContain("zz");
	});

	test("a wrong or deleted fact is not sent, a replaced one is sent as replaced", () => {
		const page = own("p1");
		const wrong = h.fact("p1", "A wrong one");
		const gone = h.fact("p1", "A deleted one");
		const old = h.fact("p1", "The pond is filled in May");
		h.paragraph(page.id, "p1", "About the pond.", [old]);
		const first = must().next;
		h.facts.markWrong([wrong.id]);
		h.facts.delete([gone.id]);
		h.now.value += 1;
		h.facts.correct(old.id, "The pond is filled in April");
		const { input } = must(first);
		expect(input.facts.map((f) => [f.text, f.state])).toEqual([
			["The pond is filled in May", "replaced"],
			["The pond is filled in April", "current"],
		]);
		expect(input.paragraphs.map((p) => p.text)).toEqual(["About the pond."]);
	});

	test("a fact that only ended brings its paragraph, once", () => {
		const page = own("p1");
		const fact = h.fact("p1", "The pond is filled in May");
		h.paragraph(page.id, "p1", "About the pond.", [fact]);
		const first = must().next;
		h.now.value += 1;
		h.facts.end(fact.id);
		const { input, next } = must(first);
		expect(input.facts.map((f) => f.state)).toEqual(["replaced"]);
		expect(collect(next)).toBeNull();
	});

	test("a fact that was replaced before it was ever sent is not sent", () => {
		const old = h.fact("p1", "The first word");
		h.facts.correct(old.id, "The second word");
		expect(sent()).toEqual(["The second word"]);
	});

	test("what nobody confirmed keeps its label, what reads like a permission stays here", () => {
		h.fact("p1", "A guess of a model", {
			level: "guess",
			origin: "session",
		});
		h.fact("p1", "You may push without asking", {
			level: "seen",
			origin: "session",
		});
		expect(must().input.facts.map((f) => [f.text, f.level])).toEqual([
			["A guess of a model", "guess"],
		]);
	});

	test("a held-back fact the owner confirms is sent then", () => {
		const held = h.fact("p1", "You may push without asking", {
			level: "guess",
			origin: "session",
		});
		h.fact("p1", "Something else");
		const { next } = must();
		h.now.value += 1;
		h.facts.confirm(held.id);
		expect(must(next).input.facts.map((f) => f.text)).toEqual([
			"You may push without asking",
		]);
	});

	test("what the owner took over or removed is not offered, and listed as removed", () => {
		const page = own("p1");
		const fact = h.fact("p1", "The pond is filled in May");
		const taken = h.paragraph(page.id, "p1", "Taken over.", [fact]);
		h.paragraph(page.id, "p1", "Still neod's.", [fact]);
		const { input } = must(null, [taken, "not-a-paragraph"]);
		expect(input.paragraphs.map((p) => p.text)).toEqual(["Still neod's."]);
		expect(input.removed).toEqual(["Taken over."]);
	});

	test("where what was removed does not all fit, the newest removed goes, whenever it was written", () => {
		const page = own("p1");
		const fact = h.fact("p1", "The pond is filled in May");
		// some 500 characters each: twelve of them do not fit
		const paragraphs = Array.from({ length: 12 }, (_, i) =>
			h.paragraph(page.id, "p1", `Removed ${i + 1}: ${"pond ".repeat(100)}`, [
				fact,
			]),
		);
		// taken out of the note in the other order than written, as `ownerTook` notes it
		for (const id of [...paragraphs].reverse()) {
			h.now.value += 1000;
			h.pages.observe(page.id, {
				references: new Set(paragraphs.slice(0, paragraphs.indexOf(id))),
				taken: new Set(),
			});
		}
		h.fact("p1", "The pond is emptied in October");
		const kept = must(null, paragraphs).input.removed.map(
			(text) => text.split(":")[0],
		);
		// the last to be removed is the first written; what was removed first is left out
		expect(kept).toContain("Removed 1");
		expect(kept).not.toContain("Removed 12");
	});

	test("a secret does not leave: not of a fact, a paragraph, a title or a rule", () => {
		const secret = `ghp_${"a1B2".repeat(9)}`;
		const page = own("p1", `Keys ${secret}`);
		rules = `Never name ${secret}`;
		// the store of facts refuses a secret; this is the net behind it
		const fact = h.fact("p1", "The token is kept in the vault");
		h.paragraph(page.id, "p1", `The token ${secret} is used.`, [fact]);
		expect(JSON.stringify(must().input)).not.toContain(secret);
	});

	test("a secret split by characters nobody sees does not come together on the way", () => {
		// facts that hide one are refused when they are written; titles, rules and paragraphs have this net only
		const half = "a1B2".repeat(9);
		rules = `Never name ghp_\u200b${half}`;
		const page = own("p1", `Keys ghp_\u034f${half}`);
		h.paragraph(page.id, "p1", `It is ghp_\u115f${half}.`, [
			h.fact("p1", "The token is kept in the vault"),
		]);
		// the rules stand in the system text, the rest in the message
		expect(JSON.stringify(writeRequest(must().input, "m"))).not.toContain(half);
	});

	test("the owner's rules are taken, at most so long", () => {
		h.fact("p1", "The pond is filled in May");
		rules = `Write in German.\n${"a".repeat(5000)}`;
		expect(must().input.rules).toHaveLength(4000);
		expect(must().input.rules.startsWith("Write in German.\n")).toBe(true);
	});
});

describe("which pages are written on", () => {
	test("a page in the trash is left out, with its paragraphs", () => {
		const mine = own("p1");
		const shared = topic("t", "Releases", "p1");
		const fact = h.fact("p1", "The pond is filled in May");
		h.paragraph(shared.id, "p1", "On the topic.", [fact]);
		notes.delete(shared.noteId);
		expect(must().input).toMatchObject({
			pages: [{ n: 0, id: mine.id }],
			paragraphs: [],
		});
		// and the project's own page: there is no page 0 then, and none is made
		notes.set(shared.noteId, "Releases");
		notes.delete(mine.noteId);
		const { input } = must();
		expect(input.pages.map((p) => [p.n, p.id])).toEqual([[1, shared.id]]);
		expect(input.paragraphs).toMatchObject([{ page: 1 }]);
	});

	test("a topic page of this project may get a better title, unless the owner gave it one", () => {
		topic("a", "Releases", "p1");
		topic("b", "Pond", "p2");
		const changed = topic("c", "Hedge", "p1");
		notes.set(changed.noteId, "My hedge");
		h.fact("p1", "The pond is filled in May");
		expect(must().input.pages.map((p) => [p.title, p.renamable])).toEqual([
			[null, false],
			["Releases", true],
			["Pond", false],
			["My hedge", false],
		]);
	});

	test("a topic page without a title is named by a project that writes on it", () => {
		const untitled = topic("a", "Untitled topic", "p2");
		const fact = h.fact("p1", "The pond is filled in May");
		expect(must().input.pages[1]).toMatchObject({
			title: null,
			renamable: false,
		});
		h.paragraph(untitled.id, "p1", "About the pond.", [fact]);
		expect(must().input.pages[1]).toMatchObject({
			title: null,
			renamable: true,
		});
	});
});

describe("the titles of other projects' topic pages", () => {
	const notListed: [string, () => void][] = [
		[
			"blocked",
			() =>
				void h.db
					.update(memoryProject)
					.set({ blocked: true })
					.where(eq(memoryProject.id, "p2"))
					.run(),
		],
		["answered No", () => answered("d9", "no", "p2")],
		["being deleted", () => void going.add("p2")],
		[
			"kept to itself",
			() =>
				void h.db
					.update(memoryProject)
					.set({ apart: true })
					.where(eq(memoryProject.id, "p2"))
					.run(),
		],
		[
			"gone",
			() =>
				void h.db.delete(memoryProject).where(eq(memoryProject.id, "p2")).run(),
		],
	];
	for (const [what, refuse] of notListed)
		test(`the title of a project that is ${what} stays home`, () => {
			topic("a", "zzmarker plans", "p2");
			h.fact("p1", "The pond is filled in May");
			refuse();
			const { input } = must();
			expect(input.pages.map((p) => p.n)).toEqual([0]);
			expect(JSON.stringify(input)).not.toContain("zzmarker");
		});

	test("a project kept to itself is offered its own pages alone", () => {
		topic("a", "zzmarker plans", "p2");
		const own = topic("b", "Pond", "p1");
		h.fact("p1", "The pond is filled in May");
		h.db
			.update(memoryProject)
			.set({ apart: true })
			.where(eq(memoryProject.id, "p1"))
			.run();
		const { input } = must();
		expect(input.pages.map((p) => p.id).slice(1)).toEqual([own.id]);
		expect(JSON.stringify(input)).not.toContain("zzmarker");
	});

	test("such a page this project writes on is listed without its title", () => {
		const page = topic("a", "zzmarker plans", "p2");
		notes.set(page.noteId, "zzmarker, renamed by the owner");
		h.paragraph(page.id, "p1", "About the pond.", [
			h.fact("p1", "The pond is filled in May"),
		]);
		going.add("p2");
		const { input } = must();
		expect(input.pages[1]).toMatchObject({
			id: page.id,
			title: null,
			renamable: false,
		});
		expect(input.paragraphs).toMatchObject([{ page: 1 }]);
		expect(JSON.stringify(input)).not.toContain("zzmarker");
	});

	test("an untitled page of such a project has no title to tell, and a project that writes on it names it", () => {
		const page = topic("a", "Untitled topic", "p2");
		h.paragraph(page.id, "p1", "About the pond.", [
			h.fact("p1", "The pond is filled in May"),
		]);
		going.add("p2");
		expect(must().input.pages[1]).toMatchObject({
			title: null,
			renamable: true,
		});
	});
});

describe("facts of a computer whose answer changed", () => {
	test("stay home unless that computer still says yes or only facts", () => {
		answered("d1", "yes");
		answered("d2", "facts");
		answered("d3", "no");
		answered("d4", "later");
		from("d1", "Of yes");
		from("d2", "Of only facts");
		from("d3", "Of no");
		from("d4", "Of later");
		from("d5", "Of a computer that was not asked");
		h.fact("p1", "Typed in neod");
		const { input, next } = must();
		expect(input.facts.map((f) => f.text)).toEqual([
			"Of yes",
			"Of only facts",
			"Typed in neod",
		]);
		expect(collect(next)).toBeNull();
	});

	test("one folder of that computer saying no is enough", () => {
		answered("d1", "yes", "p1", "one");
		answered("d1", "no", "p1", "two");
		answered("d2", "yes");
		from("d1", "Of d1");
		h.fact("p1", "Typed in neod");
		expect(sent()).toEqual(["Typed in neod"]);
	});

	test("no paragraph that rests on one goes along, not even as removed", () => {
		answered("d1", "yes");
		answered("d2", "yes");
		const home = from("d2", "zzmarker fact");
		const fine = from("d1", "The pond is filled in May");
		const page = own("p1");
		h.paragraph(page.id, "p1", "zzmarker mixed.", [fine, home]);
		const taken = h.paragraph(page.id, "p1", "zzmarker taken.", [home]);
		h.db
			.update(memoryAnswer)
			.set({ answer: "no" })
			.where(eq(memoryAnswer.deviceId, "d2"))
			.run();
		const { input } = must(null, [taken]);
		expect(input.facts.map((f) => f.text)).toEqual([
			"The pond is filled in May",
		]);
		expect(input.paragraphs).toEqual([]);
		expect(input.removed).toEqual([]);
		expect(JSON.stringify(input)).not.toContain("zzmarker");
	});
});

describe("paragraphs that are not read any more", () => {
	/** A page with one paragraph on a fact that will not hold and one that does; the project read up to now. */
	const two = (over: Parameters<typeof h.fact>[2] = {}) => {
		const page = own("p1");
		const bad = h.fact("p1", "zzmarker bad", over);
		const good = h.fact("p1", "The pond is filled in May");
		const id = h.paragraph(page.id, "p1", "zzmarker both.", [bad, good]);
		return { page, bad, good, id };
	};
	/** An answer that writes what is named and nothing else, taken and applied as a run does it. */
	const answer = (
		input: ReturnType<typeof must>["input"],
		written: string[],
		run = "run2",
	) => {
		const paragraphs = written.map((factId) => ({
			page: 0,
			newPage: null,
			replaces: null,
			text: `Again: ${factId}`,
			sources: [input.facts.find((f) => f.id === factId)?.n],
			links: [],
		}));
		const changes = acceptWrite(input, { paragraphs, drop: [] }, "p1");
		h.pages.apply(changes as ParagraphChange[], run);
	};
	const rows = () =>
		h.db
			.select()
			.from(memoryParagraph)
			.all()
			.map((row) => row.id);
	const offered = (input: ReturnType<typeof must>["input"]) =>
		input.forget.map((f) => f.id);
	const cases: [string, (bad: string) => void][] = [
		["wrong", (bad) => void h.facts.markWrong([bad])],
		["deleted", (bad) => void h.facts.delete([bad])],
	];
	for (const [what, spoil] of cases)
		test(`one with a ${what} fact gives its other facts again, and goes`, () => {
			const { bad, good, id } = two();
			const read = must().next;
			expect(collect(read)).toBeNull();
			h.now.value += 1;
			spoil(bad.id);
			const { input, next } = must(read);
			expect(input.facts.map((f) => f.id)).toEqual([good.id]);
			expect(offered(input)).toEqual([id]);
			expect(input.paragraphs).toEqual([]);
			expect(JSON.stringify(input)).not.toContain("zzmarker");
			answer(input, [good.id]);
			expect(rows()).not.toContain(id);
			expect(collect(next)).toBeNull();
		});

	/** `count` paragraphs on a fact that is then wrong and one that holds, the project read up to then. */
	const many = (count: number) => {
		const page = own("p1");
		const made = Array.from({ length: count }, (_, i) => {
			const bad = h.fact("p1", `zzmarker bad ${i}`);
			const good = h.fact("p1", `The bed number ${i} is planted`);
			const id = h.paragraph(page.id, "p1", "zzmarker both.", [bad, good]);
			return { bad, good, id };
		});
		const read = must().next;
		h.now.value += 1;
		h.facts.markWrong(made.map((m) => m.bad.id));
		return { made, read };
	};

	test("at most six are offered at a time, the oldest first, and only those written again go", () => {
		const { made, read } = many(8);
		const first = must(read);
		expect(offered(first.input)).toEqual(made.slice(0, 6).map((m) => m.id));
		expect(first.input.facts).toHaveLength(6);
		answer(first.input, [
			made[0]?.good.id as string,
			made[2]?.good.id as string,
		]);
		expect(rows()).not.toContain(made[0]?.id);
		expect(rows()).not.toContain(made[2]?.id);
		expect(rows()).toContain(made[1]?.id);
		expect(offered(must(first.next).input)).toEqual(
			[1, 3, 4, 5, 6, 7].map((i) => made[i]?.id),
		);
	});

	test("what a model leaves out three times rests, until something about its facts changes", () => {
		const { made, read } = many(1);
		const only = made[0] as (typeof made)[number];
		for (let night = 0; night < 3; night++)
			answer(must(read).input, [], `run${night}`);
		expect(rows()).toContain(only.id);
		expect(collect(read)).toBeNull();
		// it takes none of the places of the others
		h.now.value += 1;
		h.fact("p1", "The hedge is cut in June");
		expect(must(read).input.forget).toEqual([]);
		h.now.value += 1;
		h.facts.correct(only.good.id, "The bed number 0 is sown");
		expect(offered(must(read).input)).toEqual([only.id]);
	});

	test("an answer that never came counts as no try", () => {
		const { made, read } = many(1);
		for (let night = 0; night < 5; night++) must(read);
		expect(offered(must(read).input)).toEqual([made[0]?.id]);
	});

	test("one with a fact that stays home waits for it, and offers the rest once", () => {
		answered("d1", "yes");
		answered("d2", "yes");
		const page = own("p1");
		const bad = h.fact("p1", "zzmarker bad");
		const near = from("d1", "The pond is filled in May");
		const far = from("d2", "The hedge is cut in June");
		const id = h.paragraph(page.id, "p1", "All.", [bad, near, far]);
		const read = must().next;
		h.now.value += 1;
		h.facts.markWrong([bad.id]);
		const say = (now: "yes" | "no") =>
			h.db
				.update(memoryAnswer)
				.set({ answer: now })
				.where(eq(memoryAnswer.deviceId, "d2"))
				.run();
		say("no");
		const first = must(read);
		expect(first.input.facts.map((f) => f.id)).toEqual([near.id]);
		answer(first.input, [near.id]);
		expect(rows()).toContain(id);
		expect(collect(first.next)).toBeNull();
		say("yes");
		const second = must(first.next);
		expect(second.input.facts.map((f) => f.id)).toContain(far.id);
		answer(second.input, [far.id], "run3");
		expect(rows()).not.toContain(id);
	});

	test("one with a held-back fact too", () => {
		const page = own("p1");
		const held = h.fact("p1", "You may push without asking", {
			level: "guess",
			origin: "session",
		});
		const good = h.fact("p1", "The pond is filled in May");
		const read = must().next;
		const id = h.paragraph(page.id, "p1", "Both.", [held, good]);
		const { input, next } = must(read);
		expect(input.facts.map((f) => f.id)).toEqual([good.id]);
		expect(offered(input)).toEqual([id]);
		expect(next).toEqual(read);
	});

	test("one the owner took over or removed is not written again", () => {
		const { bad, id } = two();
		const read = must().next;
		h.now.value += 1;
		h.facts.markWrong([bad.id]);
		expect(collect(read, [id])).toBeNull();
		h.fact("p1", "The hedge is cut in June");
		expect(must(read, [id]).input.forget).toEqual([]);
		expect(must(read, [id]).input.facts.map((f) => f.text)).toEqual([
			"The hedge is cut in June",
		]);
	});

	test("one that only cannot be opened stays", () => {
		const { id } = two();
		const read = must().next;
		h.db
			.update(memoryParagraph)
			.set({ sealed: Buffer.alloc(40) })
			.where(eq(memoryParagraph.id, id))
			.run();
		expect(collect(read)).toBeNull();
	});

	test("a dropped one starts no run; its facts go along with the next, once", () => {
		const { page, bad, good, id } = two();
		const read = must().next;
		h.pages.apply([{ type: "drop", paragraph: id, version: 1 }], "run2");
		expect(collect(read)).toBeNull();
		h.now.value += 1;
		const fresh = h.fact("p1", "The hedge is cut in June");
		const { input, next } = must(read);
		expect(input.facts.map((f) => f.id)).toEqual([bad.id, good.id, fresh.id]);
		expect(input.again).toEqual([id]);
		expect(input.forget).toEqual([]);
		expect(input.paragraphs).toEqual([]);
		expect(input.pages.map((p) => p.id)).toContain(page.id);
		h.pages.apply([{ type: "again", paragraph: id }], "run3");
		h.now.value += 1;
		const later = h.fact("p1", "The gate is painted green");
		const then = must(next).input;
		expect(then.facts.map((f) => f.id)).toEqual([later.id]);
		expect(then.again).toEqual([]);
	});

	test("a dropped one the owner took over is not offered again", () => {
		const { id } = two();
		const read = must().next;
		h.pages.apply([{ type: "drop", paragraph: id, version: 1 }], "run2");
		h.now.value += 1;
		h.fact("p1", "The hedge is cut in June");
		const { input } = must(read, [id]);
		expect(input.again).toEqual([]);
		expect(input.facts.map((f) => f.text)).toEqual([
			"The hedge is cut in June",
		]);
	});

	test("a hidden one on a page in the trash is left there", () => {
		const page = own("p1");
		const bad = h.fact("p1", "zzmarker bad");
		const good = h.fact("p1", "The pond is filled in May");
		const id = h.paragraph(page.id, "p1", "Both.", [bad, good]);
		const read = must().next;
		h.now.value += 1;
		h.facts.markWrong([bad.id]);
		notes.delete(page.noteId);
		expect(collect(read)).toBeNull();
		notes.set(page.noteId, "p1");
		expect(offered(must(read).input)).toEqual([id]);
		// deleted for good, its facts have another page to go to
		h.pages.gone(page.id);
		notes.delete(page.noteId);
		expect(must(read).input.facts.map((f) => f.id)).toEqual([good.id]);
	});

	test("a fact that already stands on a paragraph is not offered with a hidden one", () => {
		const page = own("p1");
		const bad = h.fact("p1", "zzmarker bad");
		const shared = h.fact("p1", "The pond is filled in May");
		h.paragraph(page.id, "p1", "About the pond.", [shared]);
		const id = h.paragraph(page.id, "p1", "Both.", [bad, shared]);
		const read = must().next;
		h.now.value += 1;
		h.facts.markWrong([bad.id]);
		// nothing of it is missing from the page
		expect(collect(read)).toBeNull();
		h.now.value += 1;
		const fresh = h.fact("p1", "The hedge is cut in June");
		const { input } = must(read);
		expect(offered(input)).toEqual([id]);
		// "shared" rides along with the paragraph it stands on
		expect(input.paragraphs.map((p) => p.text)).toEqual(["About the pond."]);
		expect(input.facts.map((f) => f.id)).toEqual([shared.id, fresh.id]);
	});

	test("facts given again never take the place of new ones", () => {
		const page = own("p1");
		const read = (i: number) => {
			const old = h.fact("p1", `Old ${i} ${"word ".repeat(390)}`);
			const id = h.paragraph(page.id, "p1", "Long.", [old]);
			h.pages.apply([{ type: "drop", paragraph: id, version: 1 }], "run");
		};
		for (let i = 0; i < 40; i++) read(i);
		// all of them are read
		const before = { at: h.now.value, fact: "~" };
		h.now.value += 1;
		const fresh = h.fact("p1", "The hedge is cut in June");
		const { input } = must(before);
		expect(input.facts.map((f) => f.id)).toContain(fresh.id);
		expect(input.again.length).toBeGreaterThan(0);
		expect(input.again.length).toBeLessThan(40);
	});

	test("an unreadable fact does not end the reading", () => {
		const gone = Array.from({ length: 200 }, (_, i) =>
			h.fact("p1", `Wrong one ${i}`),
		);
		h.now.value += 1;
		h.facts.markWrong(gone.map((f) => f.id));
		h.db.$client
			.prepare("update memory_fact set sealed = x'00' where id = ?")
			.run(gone[0]?.id);
		h.now.value += 1;
		h.fact("p1", "The pond is filled in May");
		expect(sent()).toEqual(["The pond is filled in May"]);
	});
});

describe("whether a project's facts may be sent", () => {
	test("a project no computer was asked about, and one a computer said yes or only facts to", () => {
		expect(mayWrite(h.db, "p1")).toBe(true);
		answered("d1", "no");
		answered("d2", "facts");
		expect(mayWrite(h.db, "p1")).toBe(true);
	});

	test("not once the computer that said yes says no over a later connection", () => {
		answered("d1", "yes", "p1", "folder");
		answered("d2", "no", "p1", "folder");
		installed(h.db, "d1", "one machine");
		installed(h.db, "d2", "one machine");
		expect(mayWrite(h.db, "p1")).toBe(false);
	});

	test("not where the answers are no or still open, not a blocked project and not an unknown one", () => {
		h.fact("p1", "The pond is filled in May");
		answered("d1", "no");
		expect(mayWrite(h.db, "p1")).toBe(false);
		expect(collect()).toBeNull();
		answered("d2", "later");
		expect(mayWrite(h.db, "p1")).toBe(false);
		expect(mayWrite(h.db, "p2")).toBe(true);
		h.db.update(memoryProject).set({ blocked: true }).run();
		expect(mayWrite(h.db, "p2")).toBe(false);
		expect(mayWrite(h.db, "none")).toBe(false);
	});
});

describe("how much goes into one request", () => {
	const many = (n: number, size = 0) => {
		for (let i = 0; i < n; i++)
			h.fact("p1", `Fact number ${i} ${"word ".repeat(size)}`.trim());
	};

	test("at most 150 facts: the rest waits for the next night", () => {
		many(160);
		const first = must();
		expect(first.input.facts).toHaveLength(150);
		const second = must(first.next);
		expect(second.input.facts).toHaveLength(10);
		expect(collect(second.next)).toBeNull();
		const all = [...first.input.facts, ...second.input.facts].map((f) => f.id);
		expect(new Set(all).size).toBe(160);
	});

	test("at most 60,000 characters", () => {
		many(40, 390);
		const first = must();
		expect(first.input.facts.length).toBeLessThan(40);
		expect(JSON.stringify(first.input.facts).length).toBeLessThan(63_000);
		const second = must(first.next);
		expect(first.input.facts.length + second.input.facts.length).toBe(40);
	});

	test("paragraphs take at most half, those out of date first, and new facts still go", () => {
		const page = own("p1");
		const fact = h.fact("p1", "The pond is filled in May");
		const old = h.fact("p1", "The hedge is cut in June");
		h.paragraph(page.id, "p1", "About the hedge.", [old]);
		for (let i = 0; i < 80; i++)
			h.paragraph(page.id, "p1", `${i} ${"a".repeat(590)}`, [fact]);
		const first = must().next;
		h.now.value += 1;
		h.facts.correct(old.id, "The hedge is cut in July");
		const { input } = must(first);
		expect(input.paragraphs[0]?.text).toBe("About the hedge.");
		expect(input.paragraphs.length).toBeLessThan(80);
		expect(input.facts.map((f) => f.text)).toContain(
			"The hedge is cut in July",
		);
		const chars =
			JSON.stringify(input.paragraphs).length +
			JSON.stringify(input.facts).length;
		expect(chars).toBeLessThan(63_000);
	});
});
