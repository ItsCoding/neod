import { MemoryPageSettings } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { memoryCheckItem, memoryProject } from "../../db/schema.js";
import { createNotesEvents } from "../../notes/events.js";
import { createNotesStore } from "../../notes/store.js";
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
