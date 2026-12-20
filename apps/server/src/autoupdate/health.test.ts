import type { ContainerRecord } from "@neo/host";
import { describe, expect, test } from "vitest";
import { watchHealth } from "./health.js";

const box = (over: Partial<ContainerRecord>): ContainerRecord =>
	({
		id: "c1",
		name: "web-1",
		state: "running",
		health: null,
		restartCount: 0,
		exitCode: null,
		...over,
	}) as ContainerRecord;

/** A fake clock and a fake Docker: the n-th poll sees `script[n]` (the last one repeats). */
function rig(script: ContainerRecord[][]) {
	const clock = { t: 0 };
	let polls = 0;
	const abort = new AbortController();
	return {
		abort,
		polls: () => polls,
		run: (opts?: { durationMs?: number; oneShot?: string[] }) =>
			watchHealth(
				{
					containers: async () => {
						const at = script[Math.min(polls, script.length - 1)] ?? [];
						polls += 1;
						return at;
					},
					sleep: async (ms) => {
						clock.t += ms;
					},
					now: () => clock.t,
				},
				"web",
				{
					durationMs: opts?.durationMs ?? 60_000,
					pollMs: 10_000,
					signal: abort.signal,
					...(opts?.oneShot ? { oneShot: opts.oneShot } : {}),
				},
			),
	};
}

describe("watchHealth", () => {
	test("is healthy when every healthcheck says healthy", async () => {
		const r = rig([
			[
				box({ id: "a", health: "starting" }),
				box({ id: "b", name: "db-1", health: "healthy" }),
			],
			[
				box({ id: "a", health: "healthy" }),
				box({ id: "b", name: "db-1", health: "healthy" }),
			],
		]);
		expect(await r.run()).toEqual({ healthy: true, reason: null });
	});

	test("a container without a healthcheck is healthy while it keeps running", async () => {
		const r = rig([[box({ id: "a", health: null })]]);
		expect(await r.run()).toEqual({ healthy: true, reason: null });
		expect(r.polls()).toBeGreaterThan(3);
	});

	test("a restart during the watch fails early", async () => {
		const r = rig([
			[box({ id: "a" })],
			[box({ id: "a" })],
			[box({ id: "a", restartCount: 1 })],
		]);
		const result = await r.run();
		expect(result.healthy).toBe(false);
		expect(result.reason).toContain("web-1 restarted");
		expect(r.polls()).toBe(3);
	});

	test("a healthcheck that is still starting at the end fails", async () => {
		const r = rig([[box({ id: "a", health: "starting" })]]);
		const result = await r.run();
		expect(result.healthy).toBe(false);
		expect(result.reason).toContain("web-1 is starting");
	});

	test("an unhealthy healthcheck fails", async () => {
		const r = rig([[box({ id: "a", health: "unhealthy" })]]);
		expect((await r.run()).reason).toContain("web-1 is unhealthy");
	});

	test("exited on two polls in a row fails early", async () => {
		const r = rig([
			[box({ id: "a" })],
			[box({ id: "a", state: "exited", exitCode: 1 })],
			[box({ id: "a", state: "exited", exitCode: 1 })],
		]);
		const result = await r.run();
		expect(result.healthy).toBe(false);
		expect(result.reason).toContain("web-1 is exited");
		expect(r.polls()).toBe(3);
	});

	test("exited on one poll and running again passes only if the restart count did not rise", async () => {
		const risen = rig([
			[box({ id: "a" })],
			[box({ id: "a", state: "exited", exitCode: 1 })],
			[box({ id: "a", restartCount: 1 })],
		]);
		expect((await risen.run()).healthy).toBe(false);
		const same = rig([
			[box({ id: "a" })],
			[box({ id: "a", state: "exited", exitCode: 1 })],
			[box({ id: "a" })],
		]);
		expect((await same.run()).healthy).toBe(true);
	});

	test("a one-shot service (it had finished before the update too) is ignored once it has finished", async () => {
		const r = rig([
			[
				box({ id: "a" }),
				box({
					id: "job",
					name: "migrate-1",
					service: "migrate",
					state: "exited",
					exitCode: 0,
				}),
			],
		]);
		expect((await r.run({ oneShot: ["migrate"] })).healthy).toBe(true);
	});

	test("M-A4: a service that exits with 0 at once after the update, and was not a one-shot before it, is not healthy", async () => {
		const broken = box({
			id: "a",
			name: "web-1",
			service: "web",
			state: "exited",
			exitCode: 0,
		});
		// no list: strict. A list that does not name the service: the same.
		for (const oneShot of [undefined, [], ["migrate"]]) {
			const r = rig([[broken]]);
			const out = await r.run(oneShot ? { oneShot } : {});
			expect(out, JSON.stringify(oneShot)).toMatchObject({
				healthy: false,
				reason: "web-1 is exited",
			});
		}
	});

	test("no containers at all is not healthy", async () => {
		expect((await rig([[]]).run()).healthy).toBe(false);
	});

	test("an abort ends the watch with Cancelled", async () => {
		const r = rig([[box({ id: "a" })]]);
		r.abort.abort();
		expect(await r.run()).toEqual({ healthy: false, reason: "Cancelled" });
	});
});
