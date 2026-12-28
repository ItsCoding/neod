import { MemoryPageSettings } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { memoryCheckItem, memoryFact, memoryProject } from "../../db/schema.js";
import { createNotesEvents } from "../../notes/events.js";
import { createNotesStore } from "../../notes/store.js";
import { createSection } from "./section.js";
import { writePageSettings } from "./settings.js";
import { makePages, type PagesHarness } from "./test-support.js";
import { createMemoryPages, type MemoryPagesDeps } from "./wiring.js";

const HOUR = 3_600_000;

let h: PagesHarness;
beforeEach(async () => {
	h = await makePages();
	vi.useFakeTimers();
});
afterEach(async () => {
	vi.useRealTimers();
	await h.cleanup();
});

const make = (more: Partial<MemoryPagesDeps> = {}) =>
	createMemoryPages({
		db: h.db,
		clock: h.clock,
		secrets: h.secrets,
		facts: h.facts,
		notes: {
			store: createNotesStore(h.db, { clock: h.clock }),
			events: createNotesEvents(),
			live: () => undefined,
		},
		ready: () => true,
		deleted: () => false,
		decisions: {
			read: () => ({ decisions: [], damaged: false, missing: false }),
		},
		zone: () => undefined,
		...more,
	});

describe("the pages' parts", () => {
	test("without something to send with there is no run", async () => {
		const parts = make();
		expect(parts.curator).toBeUndefined();
		parts.start();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(parts.attention()).toEqual([]);
		parts.stop();
		expect(vi.getTimerCount()).toBe(0);
	});

	test("what names a gone fact or project leaves the check's list", async () => {
		h.project("p1");
		const item = (ref: string) => ({
			id: ref,
			kind: "not-confirmed" as const,
			ref,
			foundAt: 1,
		});
		const list = () =>
			h.db
				.select()
				.from(memoryCheckItem)
				.all()
				.map((r) => r.ref);
		const parts = make();
		const kept = h.fact("p1", "Kept.");
		const gone = h.fact("p1", "Gone.");
		h.db
			.insert(memoryCheckItem)
			.values([item(kept.id), item(gone.id)])
			.run();
		h.facts.delete([gone.id]);
		parts.removal.reconcile([gone.id]);
		expect(list()).toEqual([kept.id]);
		// the project goes: its facts with its row, and the listeners are told once more
		h.db.delete(memoryProject).where(eq(memoryProject.id, "p1")).run();
		await parts.removal.remove(["p1"]);
		expect(list()).toEqual([]);
	});

	test("the run looks every minute while the server runs", async () => {
		writePageSettings(h.db, MemoryPageSettings.parse({ on: true }), h.clock());
		const parts = make({
			send: {
				apiKey: () => undefined,
				usage: {
					recordPages: () => ({ costMicros: 0 }),
					sourceMonthMicros: () => 0,
				},
			},
		});
		parts.start();
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(60_000);
		h.now.value += 24 * HOUR;
		await vi.advanceTimersByTimeAsync(60_000);
		// its time came and there is no key: it says so
		expect(parts.curator?.last()).toMatchObject({ reason: "no-key" });
		parts.stop();
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("a project kept to itself", () => {
	test("what an older neod wrote of it on a shared page goes at the next start", async () => {
		h.project("p1", "garden-planner");
		h.project("p2", "recipe-box");
		const fact = h.fact("p1", "Beds are raised.");
		const parts = make();
		const section = createSection({
			db: h.db,
			notes: {
				store: createNotesStore(h.db, { clock: h.clock }),
				events: createNotesEvents(),
			},
			pages: h.pages,
		});
		const topic = section.page({
			kind: "topic",
			title: "Releases",
			madeBy: "p2",
		});
		if (!topic) throw new Error("no page");
		h.paragraph(topic.id, "p1", "The beds are raised.", [fact]);
		h.db
			.update(memoryProject)
			.set({ apart: true })
			.where(eq(memoryProject.id, "p1"))
			.run();
		parts.start();
		await vi.waitFor(() => expect(h.pages.paragraphs({})).toEqual([]));
		parts.stop();
	});

	test("its words leave the pages it shares, and are due again for its own", () => {
		h.project("p1", "garden-planner");
		h.project("p2", "recipe-box");
		const fact = h.fact("p1", "Beds are raised.");
		const parts = make();
		const section = createSection({
			db: h.db,
			notes: {
				store: createNotesStore(h.db, { clock: h.clock }),
				events: createNotesEvents(),
			},
			pages: h.pages,
		});
		const topic = section.page({
			kind: "topic",
			title: "Releases",
			madeBy: "p2",
		});
		const own = section.page({ kind: "project", project: "p1" });
		if (!topic || !own) throw new Error("no page");
		h.paragraph(topic.id, "p1", "The beds are raised.", [fact]);
		h.paragraph(topic.id, "p2", "Bread is baked on Sunday.", [
			h.fact("p2", "The oven is on the left."),
		]);
		h.paragraph(own.id, "p1", "Raised beds.", [fact]);
		// and what another wrote on a page the kept project made goes too
		const oven = h.fact("p2", "The oven is warm at seven.");
		const beds = section.page({ kind: "topic", title: "Beds", madeBy: "p1" });
		if (!beds) throw new Error("no page");
		h.paragraph(beds.id, "p2", "Bread is warm at seven.", [oven]);
		h.paragraph(beds.id, "p1", "The beds are wide.", [fact]);
		h.now.value += HOUR;
		parts.keptApart("p1");
		const on = (page: string) =>
			h.pages
				.paragraphs({})
				.filter((p) => p.page === page)
				.map((p) => p.text);
		expect(on(topic.id)).toEqual(["Bread is baked on Sunday."]);
		expect(on(own.id)).toEqual(["Raised beds."]);
		expect(on(beds.id)).toEqual(["The beds are wide."]);
		// written again on a page of the other's own at the next night
		expect(
			h.db.select().from(memoryFact).where(eq(memoryFact.id, oven.id)).get()
				?.updatedAt,
		).toBe(h.now.value);
		const [row] = h.db
			.select()
			.from(memoryFact)
			.where(eq(memoryFact.id, fact.id))
			.all();
		expect(row?.updatedAt).toBe(h.now.value);
	});
});
