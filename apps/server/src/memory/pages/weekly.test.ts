import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	memoryCheckItem,
	memoryDevice,
	memoryParagraph,
	memoryProject,
	memorySession,
} from "../../db/schema.js";
import { makePages, type PagesHarness } from "./test-support.js";
import { createWeekly, weeklyItems } from "./weekly.js";

const DAY = 86_400_000;

let h: PagesHarness;
/** Notes that are there; a page whose note is not among them is in the trash or deleted. */
let hidden: Set<string>;
let on: boolean;
beforeEach(async () => {
	h = await makePages();
	h.project("p1", "garden-planner");
	h.project("p2", "recipe-site");
	hidden = new Set();
	on = true;
});
afterEach(async () => {
	await h.cleanup();
});

const note = (id: string) =>
	hidden.has(id) ? null : { title: id.replace("note-", "") };

const found = () =>
	weeklyItems({
		db: h.db,
		facts: h.facts,
		pages: h.pages,
		note,
		now: h.clock(),
	});
const kinds = (kind: string) => found().filter((item) => item.kind === kind);

const weekly = () =>
	createWeekly({
		db: h.db,
		facts: h.facts,
		pages: h.pages,
		note,
		clock: h.clock,
		enabled: () => on,
		at: () => "02:00",
		zone: "UTC",
	});

/** Two facts, the newer one speaking against the older, which it may not replace. */
function disagree() {
	const old = h.fact("p1", "The shed is green.");
	const newer = h.fact("p1", "The shed is red.", {
		level: "seen",
		origin: "session",
		replaces: old.id,
	});
	expect(newer.contradicts).toBe(old.id);
	return { old, newer };
}

/** A conversation that is kept. */
function session(id: string) {
	h.db
		.insert(memoryDevice)
		.values({
			id: "d1",
			name: "laptop",
			platform: "linux",
			tokenId: "tok-d1",
			createdAt: 1,
		})
		.onConflictDoNothing()
		.run();
	h.db
		.insert(memorySession)
		.values({
			id,
			projectId: "p1",
			deviceId: "d1",
			externalId: `e-${id}`,
			startedAt: 1,
			lastAt: 1,
		})
		.run();
}

describe("what there is to look at", () => {
	test("two current facts that speak against each other", () => {
		const { old, newer } = disagree();
		expect(kinds("facts-disagree")).toEqual([
			{ kind: "facts-disagree", ref: newer.id, ref2: old.id },
		]);
		h.facts.markWrong([old.id]);
		expect(kinds("facts-disagree")).toEqual([]);
	});

	test("a decision or preference older than 180 days that nobody confirmed or pinned", () => {
		const said = h.fact("p1", "Beds are raised.", { level: "said" });
		const liked = h.fact("p1", "Labels are wooden.", {
			level: "seen",
			kind: "preference",
		});
		h.fact("p1", "The hose is long.", { level: "said", kind: "fact" });
		h.fact("p1", "The gate is shut.");
		const pinned = h.fact("p1", "The path is gravel.", { level: "said" });
		h.facts.pin(pinned.id, true);
		expect(kinds("not-confirmed")).toEqual([]);
		h.now.value += 181 * DAY;
		h.fact("p1", "The new bench is oak.", { level: "said" });
		expect(
			kinds("not-confirmed")
				.map((item) => item.ref)
				.sort(),
		).toEqual([said.id, liked.id].sort());
	});

	test("a page with no link in or out", () => {
		const a = h.own("p1");
		const b = h.own("p2");
		const c = h.topic("t1", "Soil", "p1");
		h.paragraph(a.id, "p1", "Beds.", [h.fact("p1", "Beds.")], [b.id]);
		h.paragraph(b.id, "p2", "Soup.", [h.fact("p2", "Soup.")]);
		h.paragraph(c.id, "p1", "Clay.", [h.fact("p1", "Clay.")]);
		// one with nothing on it is not listed, nor one that is in the trash
		h.topic("t2", "Empty", "p1");
		expect(kinds("few-links").map((item) => item.ref)).toEqual([c.id]);
		hidden.add(c.noteId);
		expect(kinds("few-links")).toEqual([]);
	});

	test("a paragraph whose conversations the keep time has removed", () => {
		session("s1");
		const from = (session: string, stored: boolean) => ({
			source: {
				type: "session" as const,
				session,
				number: 1,
				device: "d1",
				stored,
			},
		});
		const page = h.own("p1");
		const kept = h.fact("p1", "Kept.", from("s1", true));
		const gone = h.fact("p1", "Gone.", from("s2", true));
		const never = h.fact("p1", "Never kept.", from("s3", false));
		const lost = h.paragraph(page.id, "p1", "Only from a gone one.", [gone]);
		h.paragraph(page.id, "p1", "Also from a kept one.", [gone, kept]);
		h.paragraph(page.id, "p1", "Only facts folder.", [never]);
		expect(kinds("source-gone")).toEqual([
			{ kind: "source-gone", ref: lost, ref2: null },
		]);
	});
});

describe("once a week", () => {
	const rows = () => h.db.select().from(memoryCheckItem).all();
	/** Monday, 2027-01-18, in UTC. */
	const MONDAY = Date.UTC(2027, 0, 18);

	test("Mondays after the night's time, and made up after downtime", () => {
		h.now.value = MONDAY - 2 * DAY;
		disagree();
		const w = weekly();
		// switched on just now: the first check is on the next Monday
		w.tick();
		expect(rows()).toEqual([]);
		h.now.value = MONDAY + 3_600_000;
		w.tick();
		expect(rows()).toEqual([]);
		h.now.value = MONDAY + 3 * 3_600_000;
		w.tick();
		expect(rows()).toHaveLength(1);
		// not again that week
		h.db.delete(memoryCheckItem).run();
		h.now.value = MONDAY + 4 * DAY;
		w.tick();
		expect(rows()).toEqual([]);
		// the server was off over the next Monday
		h.now.value = MONDAY + 9 * DAY;
		w.tick();
		expect(rows()).toHaveLength(1);
	});

	test("not while page writing is switched off; it needs no key", () => {
		h.now.value = MONDAY - 2 * DAY;
		disagree();
		on = false;
		const w = weekly();
		w.tick();
		h.now.value = MONDAY + 7 * DAY;
		w.tick();
		expect(rows()).toEqual([]);
		on = true;
		w.tick();
		h.now.value = MONDAY + 15 * DAY;
		w.tick();
		expect(rows()).toHaveLength(1);
	});

	test("an item says what it is about, only while it is true", () => {
		const { old, newer } = disagree();
		const page = h.own("p1");
		h.paragraph(page.id, "p1", "Beds.", [h.fact("p1", "Beds.")]);
		const w = weekly();
		w.run();
		const list = w.list();
		expect(list.map((item) => item.kind).sort()).toEqual([
			"facts-disagree",
			"few-links",
		]);
		expect(
			list.find((i) => i.kind === "facts-disagree")?.facts.map((f) => f.id),
		).toEqual([newer.id, old.id]);
		expect(list.find((i) => i.kind === "few-links")?.page).toEqual({
			id: page.id,
			noteId: page.noteId,
			title: "p1",
		});
		h.facts.markWrong([old.id]);
		expect(w.list().map((item) => item.kind)).toEqual(["few-links"]);
		w.run();
		expect(rows()).toHaveLength(1);
	});

	test("a dismissed item stays away", () => {
		disagree();
		const w = weekly();
		w.run();
		const [item] = w.list();
		expect(w.dismiss(item?.id as string)).toBe(true);
		expect(w.list()).toEqual([]);
		w.run();
		expect(w.list()).toEqual([]);
		expect(w.dismiss("nothing")).toBe(false);
	});

	test("what names a fact, a paragraph, a page or a project goes with it", () => {
		const { newer } = disagree();
		const page = h.own("p1");
		session("s1");
		const paragraph = h.paragraph(page.id, "p1", "Beds.", [
			h.fact("p1", "Beds.", {
				source: {
					type: "session",
					session: "s1",
					number: 1,
					device: "d1",
					stored: true,
				},
			}),
		]);
		h.db.delete(memorySession).run();
		const w = weekly();
		w.run();
		expect(
			rows()
				.map((r) => r.kind)
				.sort(),
		).toEqual(["facts-disagree", "few-links", "source-gone"]);
		for (const item of w.list()) w.dismiss(item.id);

		h.facts.delete([newer.id]);
		w.prune();
		expect(rows().map((r) => r.kind)).not.toContain("facts-disagree");
		h.db.delete(memoryParagraph).where(eq(memoryParagraph.id, paragraph)).run();
		w.prune();
		expect(rows().map((r) => r.kind)).toEqual(["few-links"]);
		h.db.delete(memoryProject).where(eq(memoryProject.id, "p1")).run();
		h.pages.gone(page.id);
		w.prune();
		expect(rows()).toEqual([]);
	});
});
