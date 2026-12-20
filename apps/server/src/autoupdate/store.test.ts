import { randomUUID } from "node:crypto";
import { DEFAULT_AUTO_UPDATE } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { setting } from "../db/schema.js";
import { AutoUpdateStore } from "./store.js";

const opened: Array<{ $client: { close(): void } }> = [];
afterEach(() => {
	for (const db of opened.splice(0)) db.$client.close();
});

function setup(start = 1_000) {
	const db = openDb(":memory:");
	opened.push(db);
	runMigrations(db);
	let now = start;
	const store = new AutoUpdateStore(db, () => now);
	return {
		db,
		store,
		tick: (ms: number) => {
			now += ms;
		},
	};
}

const finish = {
	outcome: "updated" as const,
	summary: "ok",
	held: [],
	safety: null,
	level: null,
	rebootWaiting: false,
};

describe("defaults", () => {
	test("returns the defaults with no row", () => {
		expect(setup().store.defaults()).toEqual(DEFAULT_AUTO_UPDATE);
	});

	test("round-trips a stored value", () => {
		const { store } = setup();
		const next = { ...DEFAULT_AUTO_UPDATE, mode: "auto" as const };
		store.setDefaults(next);
		expect(store.defaults()).toEqual(next);
	});

	test("falls back to the defaults on invalid stored JSON", () => {
		const { db, store } = setup();
		db.insert(setting)
			.values({ key: "autoUpdate.defaults", value: { mode: 12 }, updatedAt: 1 })
			.run();
		expect(store.defaults()).toEqual(DEFAULT_AUTO_UPDATE);
	});
});

describe("items", () => {
	test("upsertItem gives a stable id per (kind, ref) and updates the name", () => {
		const { store } = setup();
		const a = store.upsertItem("stack", "s1", "web");
		const b = store.upsertItem("stack", "s1", "web2");
		expect(b.id).toBe(a.id);
		expect(store.item(a.id)?.name).toBe("web2");
		expect(store.upsertItem("vm", "s1", "web").id).not.toBe(a.id);
		expect(store.items()).toHaveLength(2);
	});

	test("setOverrides stores the overrides", () => {
		const { store } = setup();
		const i = store.upsertItem("stack", "s1", "web");
		expect(i.overrides).toEqual({});
		store.setOverrides(i.id, { mode: "auto" });
		expect(store.item(i.id)?.overrides).toEqual({ mode: "auto" });
	});

	test("hold and release set and clear the reason", () => {
		const { store, tick } = setup();
		const i = store.upsertItem("stack", "s1", "web");
		tick(500);
		store.hold(i.id, "rolled back");
		const held = store.item(i.id);
		expect(held?.holdReason).toBe("rolled back");
		expect(held?.heldAt).toBe(1_500);
		store.release(i.id);
		expect(store.item(i.id)?.holdReason).toBeNull();
		expect(store.item(i.id)?.heldAt).toBeNull();
	});

	test("setSudoCheck stores and clears the check", () => {
		const { store } = setup();
		const i = store.upsertItem("vm", "m1", "vm1");
		const check = { at: 5, ok: true, hash: "h", detail: "" };
		store.setSudoCheck(i.id, check);
		expect(store.item(i.id)?.sudoCheck).toEqual(check);
		store.setSudoCheck(i.id, null);
		expect(store.item(i.id)?.sudoCheck).toBeNull();
	});

	test("setNextDue stores the next slot", () => {
		const { store } = setup();
		const i = store.upsertItem("stack", "s1", "web");
		store.setNextDue(i.id, 9_000);
		expect(store.item(i.id)?.nextDue).toBe(9_000);
	});
});

describe("runs", () => {
	test("lifecycle: start, update the steps, finish", () => {
		const { store, tick } = setup();
		const i = store.upsertItem("stack", "s1", "web");
		const runId = randomUUID();
		const run = store.startRun(i.id, runId, "job000000001");
		expect(run.outcome).toBeNull();
		expect(store.openRuns().map((r) => r.id)).toEqual([runId]);
		expect(store.item(i.id)?.lastRunId).toBe(runId);
		expect(store.item(i.id)?.lastRunAt).toBe(1_000);

		const step = {
			name: "Check",
			state: "done" as const,
			startedAt: 1_000,
			endedAt: 1_001,
			detail: null,
			jobId: null,
		};
		store.updateRun(runId, { steps: [step] });
		expect(store.run(runId)?.steps).toEqual([step]);

		tick(2_000);
		store.finishRun(runId, finish);
		const done = store.run(runId);
		expect(done?.outcome).toBe("updated");
		expect(done?.finishedAt).toBe(3_000);
		expect(done?.summary).toBe("ok");
		expect(store.openRuns()).toEqual([]);
		expect(store.item(i.id)?.lastRunId).toBe(runId);
		expect(store.item(i.id)?.lastRunAt).toBe(1_000);
	});

	test("runs lists newest first, per item or for all", () => {
		const { store, tick } = setup();
		const a = store.upsertItem("stack", "a", "a");
		const b = store.upsertItem("stack", "b", "b");
		const ids: string[] = [];
		for (const item of [a, b, a]) {
			const id = randomUUID();
			ids.push(id);
			store.startRun(item.id, id, null);
			tick(10);
		}
		expect(store.runs({ limit: 10 }).map((r) => r.id)).toEqual(
			[...ids].reverse(),
		);
		expect(store.runs({ itemId: a.id, limit: 10 }).map((r) => r.id)).toEqual([
			ids[2],
			ids[0],
		]);
		expect(store.runs({ limit: 1 })).toHaveLength(1);
	});

	test("mergedLater: a run whose snapshot a later run merged no longer lists one, and says so (M-8)", () => {
		const { store } = setup();
		const i = store.upsertItem("vm", "m1", "web-vm");
		const id = randomUUID();
		store.startRun(i.id, id, null);
		const ref = {
			kind: "vm-snapshot" as const,
			name: `neo-au-${id}`,
			firmware: true,
			merge: "updated" as const,
		};
		store.finishRun(id, {
			...finish,
			summary: "Updated 2 packages, the safety snapshot could not be merged",
			safety: ref,
		});
		expect(store.run(id)?.safety).toEqual(ref);
		store.mergedLater(id);
		const after = store.run(id);
		expect(after?.safety).toBeNull();
		expect(after?.summary).toContain("could not be merged");
		expect(after?.summary).toContain("merged later");
		// a second call, or a run that has no snapshot, changes nothing
		store.mergedLater(id);
		expect(store.run(id)?.summary).toBe(after?.summary);
		const other = randomUUID();
		store.startRun(i.id, other, null);
		store.finishRun(other, finish);
		store.mergedLater(other);
		expect(store.run(other)?.summary).toBe("ok");
	});

	test("markSeen sets seen", () => {
		const { store } = setup();
		const i = store.upsertItem("stack", "a", "a");
		const id = randomUUID();
		store.startRun(i.id, id, null);
		store.finishRun(id, { ...finish, outcome: "failed", level: "warn" });
		expect(store.run(id)?.seen).toBe(false);
		store.markSeen(id);
		expect(store.run(id)?.seen).toBe(true);
	});

	test("prune keeps the newest 50 runs of an item and leaves other items alone", () => {
		const { store, tick } = setup();
		const a = store.upsertItem("stack", "a", "a");
		const b = store.upsertItem("stack", "b", "b");
		for (let n = 0; n < 55; n++) {
			store.startRun(a.id, randomUUID(), null);
			tick(1);
		}
		for (let n = 0; n < 3; n++) {
			store.startRun(b.id, randomUUID(), null);
			tick(1);
		}
		const newest = store.runs({ itemId: a.id, limit: 200 }).slice(0, 50);
		store.prune(a.id);
		expect(store.runs({ itemId: a.id, limit: 200 }).map((r) => r.id)).toEqual(
			newest.map((r) => r.id),
		);
		expect(store.runs({ itemId: b.id, limit: 200 })).toHaveLength(3);
	});

	test("deleting an item deletes its runs", () => {
		const { store } = setup();
		const i = store.upsertItem("stack", "a", "a");
		const id = randomUUID();
		store.startRun(i.id, id, null);
		store.removeItem(i.id);
		expect(store.item(i.id)).toBeNull();
		expect(store.run(id)).toBeNull();
	});
});
