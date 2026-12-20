import { afterEach, describe, expect, test, vi } from "vitest";
import { runMockEngine } from "./mock-engine.js";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("runMockEngine", () => {
	test("finishes ok after about ten seconds, with plausible numbers and no network", async () => {
		vi.useFakeTimers();
		const boom = vi.fn(() => {
			throw new Error("the mock engine must not use the network");
		});
		vi.stubGlobal("fetch", boom);
		const labels: string[] = [];
		const phases: string[] = [];
		const promise = runMockEngine({
			signal: new AbortController().signal,
			onProgress: (live) => {
				labels.push(live.label);
				phases.push(live.phase);
			},
		});
		await vi.advanceTimersByTimeAsync(12_000);
		const r = await promise;
		expect(boom).not.toHaveBeenCalled();
		expect(r.status).toBe("ok");
		expect(r.error).toBeNull();
		expect(r.downBps).toBeGreaterThan(100e6);
		expect(r.downBps).toBeLessThan(200e6);
		expect(r.upBps).toBeGreaterThan(15e6);
		expect(r.upBps).toBeLessThan(35e6);
		expect(r.latencyMs).toBeGreaterThan(10);
		expect(r.latencyMs).toBeLessThan(30);
		expect(r.loss).toBe(0);
		expect(r).toMatchObject({
			colo: "FRA",
			city: "Cologne",
			publicIp: "192.0.2.10",
			ipVersion: 4,
			lossReason: null,
		});
		expect(r.scores).not.toBeNull();
		expect(r.points?.bandwidth.some((p) => p.dir === "down")).toBe(true);
		expect(r.points?.bandwidth.some((p) => p.dir === "up")).toBe(true);
		expect(r.points?.latency.map((p) => p.kind)).toEqual(
			expect.arrayContaining(["idle", "down", "up"]),
		);
		expect(labels).toContain("Measuring latency");
		expect(labels.some((l) => l.startsWith("Measuring download"))).toBe(true);
		expect(labels.some((l) => l.startsWith("Measuring upload"))).toBe(true);
		expect(phases.at(-1)).toBe("done");
	});

	test("takes about ten seconds, not one", async () => {
		vi.useFakeTimers();
		let done = false;
		const promise = runMockEngine({
			signal: new AbortController().signal,
			onProgress: () => {},
		}).then((r) => {
			done = true;
			return r;
		});
		await vi.advanceTimersByTimeAsync(5000);
		expect(done).toBe(false);
		await vi.advanceTimersByTimeAsync(7000);
		await promise;
		expect(done).toBe(true);
	});

	test("an abort ends it at once with the three-minute line", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const promise = runMockEngine({
			signal: controller.signal,
			onProgress: () => {},
		});
		await vi.advanceTimersByTimeAsync(2500);
		controller.abort();
		const r = await promise;
		expect(r.status).toBe("partial");
		expect(r.error).toBe("The test took longer than 3 minutes");
	});
});
