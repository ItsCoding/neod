import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import type { EngineResult } from "./engine.js";
import { createSpeedtest } from "./wire.js";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function build(
	options: Parameters<typeof createSpeedtest>[1],
	errors: string[] = [],
) {
	const db = openDb(":memory:");
	runMigrations(db);
	const parts = createSpeedtest(
		{
			db,
			clock: () => Date.now(),
			internet: () => "up",
			gate: () => true,
			onError: (what) => errors.push(what),
		},
		options,
	);
	return { db, parts };
}

describe("createSpeedtest", () => {
	test("the mock host runs the fake engine and its fake edge: no fetch, no process", async () => {
		vi.useFakeTimers();
		const boom = vi.fn(() => {
			throw new Error("nothing may leave the machine");
		});
		vi.stubGlobal("fetch", boom);
		const { db, parts } = build({ mock: true });
		const { runId } = parts.service.runNow();
		await vi.advanceTimersByTimeAsync(12_000);
		const run = parts.service.get(runId);
		expect(run).toMatchObject({
			status: "ok",
			trigger: "manual",
			colo: "FRA",
			coloCity: "Frankfurt-am-Main",
		});
		expect(run?.coloLat).toBeCloseTo(50.03, 1);
		expect(boom).not.toHaveBeenCalled();
		parts.stop();
		db.$client.close();
	});

	test("an engine in the options replaces the mock and the real one", async () => {
		const engine = vi.fn(
			async () => ({ status: "failed", error: "x" }) as unknown as EngineResult,
		);
		const { db, parts } = build({ engine, mock: true });
		const { runId } = parts.service.runNow();
		await vi.waitFor(() =>
			expect(parts.service.get(runId)?.finishedAt).not.toBeNull(),
		);
		expect(engine).toHaveBeenCalledTimes(1);
		db.$client.close();
	});

	test("without mock, real or engine a run measures nothing: failed at once, no fetch", async () => {
		const boom = vi.fn(() => {
			throw new Error("nothing may leave the machine");
		});
		vi.stubGlobal("fetch", boom);
		const { db, parts } = build({});
		const { runId } = parts.service.runNow();
		await vi.waitFor(() =>
			expect(parts.service.get(runId)?.finishedAt).not.toBeNull(),
		);
		expect(parts.service.get(runId)).toMatchObject({
			status: "failed",
			error: "This host does not measure",
		});
		expect(boom).not.toHaveBeenCalled();
		db.$client.close();
	});

	test("the real option is what reaches Cloudflare (here a fetch that refuses)", async () => {
		const refuse = vi.fn(() => {
			throw new Error("stub: no network in tests");
		});
		vi.stubGlobal("fetch", refuse);
		const { db, parts } = build({ real: true });
		const { runId } = parts.service.runNow();
		await vi.waitFor(() =>
			expect(parts.service.get(runId)?.finishedAt).not.toBeNull(),
		);
		expect(refuse).toHaveBeenCalled();
		expect(String(refuse.mock.calls[0])).toContain("speed.cloudflare.com");
		db.$client.close();
	});

	test("start and stop are the service's: the timer is the injected one", () => {
		const set = vi.fn(() => ({ unref() {} }) as never);
		const clear = vi.fn();
		const { db, parts } = build({
			mock: true,
			setTimer: set as never,
			clearTimer: clear,
		});
		parts.start();
		expect(set).toHaveBeenCalledTimes(1);
		parts.stop();
		expect(clear).toHaveBeenCalledTimes(1);
		db.$client.close();
	});
});
