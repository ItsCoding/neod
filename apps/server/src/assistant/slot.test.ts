import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { assistantChat, assistantRun } from "../db/schema.js";
import { createSlot, type SlotView, sweepInterrupted } from "./slot.js";

// The one run slot of the process and the start-up sweep that frees it after a restart.

const run = () => {
	let stops = 0;
	let finish: () => void = () => undefined;
	const done = new Promise<void>((resolve) => {
		finish = resolve;
	});
	return { stop: () => stops++, done, stops: () => stops, finish };
};

describe("the slot", () => {
	test("one run at a time: another chat, the same chat and a stopping run are refused", () => {
		const slot = createSlot();
		expect(slot.claim("a")).toEqual({ ok: true });
		expect(slot.claim("b")).toMatchObject({ ok: false, reason: "busy" });
		expect(slot.claim("a")).toMatchObject({ ok: false, reason: "answering" });
		slot.start("a", "r1", run());
		slot.stop("a");
		expect(slot.claim("b")).toMatchObject({ ok: false, reason: "stopping" });
		expect(slot.claim("a")).toMatchObject({ ok: false, reason: "stopping" });
		slot.release("a");
		expect(slot.claim("b")).toEqual({ ok: true });
	});

	test("a waiting or paused run keeps the slot", () => {
		const slot = createSlot();
		slot.claim("a");
		slot.start("a", "r1", run());
		slot.setState("a", "waiting");
		expect(slot.claim("b")).toMatchObject({ ok: false, reason: "busy" });
		slot.setState("a", "paused");
		expect(slot.claim("b")).toMatchObject({ ok: false, reason: "busy" });
		expect(slot.current()).toEqual({
			chatId: "a",
			runId: "r1",
			state: "paused",
		});
	});

	test("a stop that comes before the run exists is carried out when it starts", () => {
		const slot = createSlot();
		slot.claim("a");
		expect(slot.stop("a")).toBe(true);
		const started = run();
		slot.start("a", "r1", started);
		expect(started.stops()).toBe(1);
		// a second stop is the same stop
		slot.stop("a");
		expect(started.stops()).toBe(1);
	});

	test("a stopping run stays stopping when the turn reports running again", () => {
		const slot = createSlot();
		slot.claim("a");
		slot.start("a", "r1", run());
		slot.stop("a");
		slot.setState("a", "running");
		slot.setState("a", "waiting");
		slot.setState("a", "paused");
		expect(slot.current()?.state).toBe("stopping");
	});

	test("stop and release only touch the chat that holds the slot", () => {
		const slot = createSlot();
		slot.claim("a");
		const started = run();
		slot.start("a", "r1", started);
		expect(slot.stop("b")).toBe(false);
		slot.release("b");
		slot.setState("b", "waiting");
		expect(slot.current()).toEqual({
			chatId: "a",
			runId: "r1",
			state: "running",
		});
		expect(started.stops()).toBe(0);
		expect(slot.holds("a")).toBe(true);
		expect(slot.holds("b")).toBe(false);
	});

	test("every change is reported, with the state at that moment", () => {
		const seen: Array<SlotView | null> = [];
		const slot = createSlot((view) => seen.push(view));
		slot.claim("a");
		slot.start("a", "r1", run());
		slot.setState("a", "waiting");
		slot.setState("a", "waiting");
		slot.release("a");
		expect(seen).toEqual([
			{ chatId: "a", runId: null, state: "running" },
			{ chatId: "a", runId: "r1", state: "running" },
			{ chatId: "a", runId: "r1", state: "waiting" },
			null,
		]);
	});

	test("stopAll stops the run and waits for it, for a bounded time", async () => {
		const slot = createSlot();
		slot.claim("a");
		const started = run();
		slot.start("a", "r1", started);
		const waited = slot.stopAll(2000);
		expect(started.stops()).toBe(1);
		started.finish();
		await waited;
		const stuck = createSlot();
		stuck.claim("a");
		stuck.start("a", "r2", run());
		const t0 = Date.now();
		await stuck.stopAll(60);
		expect(Date.now() - t0).toBeLessThan(1000);
	});
});

describe("sweepInterrupted", () => {
	function seeded() {
		const db = openDb(":memory:");
		runMigrations(db);
		const chat = (id: string, state: string, needsYou = false) =>
			db
				.insert(assistantChat)
				.values({
					id,
					title: id,
					model: "claude-sonnet-5-5",
					level: "normal",
					state,
					needsYou,
					createdAt: 1,
					updatedAt: 1,
				})
				.run();
		const row = (id: string, chatId: string, state: string, endedAt?: number) =>
			db
				.insert(assistantRun)
				.values({
					id,
					chatId,
					state,
					startedAt: 1,
					...(endedAt && { endedAt }),
				})
				.run();
		return { db, chat, row };
	}

	test("active runs become interrupted and their chats go idle without the needs-you mark", () => {
		const { db, chat, row } = seeded();
		chat("running", "running");
		chat("waiting", "waiting", true);
		chat("paused", "paused", true);
		chat("stopping", "stopping");
		chat("idle", "idle", true);
		for (const state of ["running", "waiting", "paused", "stopping"])
			row(`r-${state}`, state, state);
		row("r-done", "idle", "done", 5);
		row("r-failed", "idle", "failed", 5);
		expect(sweepInterrupted(db, 99)).toBe(4);
		const runs = Object.fromEntries(
			db
				.select()
				.from(assistantRun)
				.all()
				.map((r) => [r.id, r]),
		);
		for (const state of ["running", "waiting", "paused", "stopping"])
			expect(runs[`r-${state}`]).toMatchObject({
				state: "interrupted",
				endedAt: 99,
			});
		expect(runs["r-done"]).toMatchObject({ state: "done", endedAt: 5 });
		expect(runs["r-failed"]).toMatchObject({ state: "failed", endedAt: 5 });
		const chats = Object.fromEntries(
			db
				.select()
				.from(assistantChat)
				.all()
				.map((c) => [c.id, c]),
		);
		for (const id of ["running", "waiting", "paused", "stopping"])
			expect(chats[id]).toMatchObject({ state: "idle", needsYou: false });
		// a chat that finished and was not seen keeps its mark
		expect(chats.idle).toMatchObject({ state: "idle", needsYou: true });
		// nothing left to do the second time
		expect(sweepInterrupted(db, 100)).toBe(0);
	});
});
