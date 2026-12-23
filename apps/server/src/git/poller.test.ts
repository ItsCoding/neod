import { describe, expect, test, vi } from "vitest";
import { GitPoller } from "./poller.js";

function rig(over: { interval?: number } = {}) {
	let now = 0;
	const targets = [{ name: "a", pollMinutes: 5, failCount: 0 }];
	const checked: string[] = [];
	const poller = new GitPoller({
		service: {
			pollTargets: () => targets.map((t) => ({ ...t })),
			check: async (name: string) => {
				checked.push(name);
				return { head: null, deployed: false };
			},
		},
		clock: () => now,
		random: () => 0,
		intervalOverrideSeconds: over.interval,
	});
	return {
		poller,
		targets,
		checked,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

describe("GitPoller", () => {
	test("a stack is checked at once, then every pollMinutes", async () => {
		const r = rig();
		await r.poller.tick();
		expect(r.checked).toEqual(["a"]);
		r.advance(4 * 60_000);
		await r.poller.tick();
		expect(r.checked).toEqual(["a"]);
		r.advance(61_000);
		await r.poller.tick();
		expect(r.checked).toEqual(["a", "a"]);
	});

	test("jitter adds up to 20 %", async () => {
		let now = 0;
		const checked: number[] = [];
		const poller = new GitPoller({
			service: {
				pollTargets: () => [{ name: "a", pollMinutes: 1, failCount: 0 }],
				check: async () => {
					checked.push(now);
					return { head: null, deployed: false };
				},
			},
			clock: () => now,
			random: () => 1,
		});
		await poller.tick();
		now += 60_000;
		await poller.tick();
		expect(checked).toHaveLength(1);
		now += 12_001;
		await poller.tick();
		expect(checked).toHaveLength(2);
	});

	test("after failures the wait doubles, at most an hour", async () => {
		const r = rig();
		r.targets[0] = { name: "a", pollMinutes: 5, failCount: 2 };
		await r.poller.tick();
		r.advance(19 * 60_000);
		await r.poller.tick();
		expect(r.checked).toHaveLength(1);
		r.advance(2 * 60_000);
		await r.poller.tick();
		expect(r.checked).toHaveLength(2);
		r.targets[0] = { name: "a", pollMinutes: 60, failCount: 6 };
		r.advance(60 * 60_000 + 1);
		await r.poller.tick();
		expect(r.checked).toHaveLength(3);
		r.advance(59 * 60_000);
		await r.poller.tick();
		expect(r.checked).toHaveLength(3);
	});

	test("a stack that leaves poll mode is forgotten, and comes back with a check at once", async () => {
		const r = rig();
		await r.poller.tick();
		const kept = r.targets.splice(0);
		await r.poller.tick();
		r.targets.push(...kept);
		await r.poller.tick();
		expect(r.checked).toHaveLength(2);
	});

	test("the test override makes every interval that many seconds", async () => {
		const r = rig({ interval: 10 });
		await r.poller.tick();
		r.advance(9_000);
		await r.poller.tick();
		expect(r.checked).toHaveLength(1);
		r.advance(1_001);
		await r.poller.tick();
		expect(r.checked).toHaveLength(2);
	});

	test("a check that throws does not stop the schedule", async () => {
		let now = 0;
		let calls = 0;
		const errors: unknown[] = [];
		const poller = new GitPoller({
			service: {
				pollTargets: () => [{ name: "a", pollMinutes: 1, failCount: 0 }],
				check: async () => {
					calls += 1;
					throw new Error("boom");
				},
			},
			clock: () => now,
			random: () => 0,
			onError: (e) => errors.push(e),
		});
		await poller.tick();
		now += 61_000;
		await poller.tick();
		expect(calls).toBe(2);
		expect(errors).toHaveLength(2);
	});
});

describe("GitPoller and the sweep of day-old draft keys", () => {
	test("sweeps when it starts and then every hour, until it stops", () => {
		vi.useFakeTimers();
		try {
			let sweeps = 0;
			const poller = new GitPoller({
				service: {
					pollTargets: () => [],
					check: async () => ({ head: null, deployed: false }),
				},
				clock: () => Date.now(),
				sweep: () => {
					sweeps += 1;
				},
			});
			poller.start();
			expect(sweeps).toBe(1);
			vi.advanceTimersByTime(3_600_000);
			expect(sweeps).toBe(2);
			poller.stop();
			vi.advanceTimersByTime(3 * 3_600_000);
			expect(sweeps).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});

	test("a sweep that fails is reported and does not stop the server from starting", () => {
		const errors: unknown[] = [];
		const poller = new GitPoller({
			service: {
				pollTargets: () => [],
				check: async () => ({ head: null, deployed: false }),
			},
			clock: () => 0,
			sweep: () => {
				throw new Error("the database is busy");
			},
			onError: (error) => errors.push(error),
		});
		expect(() => poller.start()).not.toThrow();
		poller.stop();
		expect(errors).toHaveLength(1);
	});
});
