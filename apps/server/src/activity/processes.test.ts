import { NeoError, type ProcessesEvent, type ProcTopResult } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { ProcessesService, type ProcessesTimers } from "./processes.js";

const row = (
	pid: number,
	cpuPct: number,
	scope = { kind: "host", name: "host" },
) => ({
	pid,
	user: "root",
	name: `p${pid}`,
	command: `/bin/p${pid}`,
	cpuPct,
	rssBytes: pid * 1000,
	scope,
});

const answer = (
	sort: "cpu" | "mem",
	rows = [row(1, 5), row(2, 3), row(3, 1)],
): ProcTopResult =>
	({
		sort,
		sampledAt: 1,
		windowMs: 400,
		cpuCount: 4,
		memTotalBytes: 1,
		totalProcesses: rows.length,
		truncated: false,
		processes: rows,
	}) as ProcTopResult;

/** Timers that run only when a test says so, and a clock that moves only when a test says so. */
function rig(
	options: { fail?: () => Error | null; rows?: ReturnType<typeof row>[] } = {},
) {
	let now = 1_000_000;
	const calls: Array<{ sort: string; limit: number }> = [];
	const pending: Array<{ at: number; callback: () => void; id: number }> = [];
	let nextId = 1;
	const timers: ProcessesTimers = {
		setTimeout(callback, ms) {
			const entry = { at: now + ms, callback, id: nextId++ };
			pending.push(entry);
			return entry;
		},
		clearTimeout(handle) {
			const index = pending.indexOf(handle as (typeof pending)[number]);
			if (index >= 0) pending.splice(index, 1);
		},
	};
	let release: (() => void) | null = null;
	let hold = false;
	const helper = {
		async call(op: string, args: { sort: "cpu" | "mem"; limit: number }) {
			expect(op).toBe("proc.top");
			calls.push(args);
			if (hold) await new Promise<void>((resolve) => (release = resolve));
			const failure = options.fail?.();
			if (failure) throw failure;
			return answer(args.sort, options.rows);
		},
	};
	const containers: Array<{
		id: string;
		name: string;
		stack: string | null;
		service: string | null;
	}> = [];
	const service = new ProcessesService({
		helper: helper as never,
		docker: { containers: async () => containers as never },
		clock: () => now,
		timers,
	});
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	return {
		service,
		calls,
		containers,
		pending,
		advance(ms: number) {
			now += ms;
		},
		/** Fires the next timer (moving the clock to it) and lets the work it starts finish. */
		async fire() {
			pending.sort((a, b) => a.at - b.at);
			const next = pending.shift();
			if (!next) throw new Error("no timer is armed");
			now = Math.max(now, next.at);
			next.callback();
			await settle();
		},
		settle,
		holdHelper() {
			hold = true;
		},
		releaseHelper() {
			hold = false;
			release?.();
		},
	};
}

describe("top", () => {
	test("asks the helper for the most it gives, and cuts the list to what the caller wants", async () => {
		const { service, calls } = rig();
		const event = await service.top("cpu", 2);
		expect(calls).toEqual([{ sort: "cpu", limit: 100 }]);
		expect(
			event.kind === "top" && event.top.processes.map((p) => p.pid),
		).toEqual([1, 2]);
		expect(event.kind === "top" && event.stale).toBe(false);
	});

	test("a second call within the gap gets the same answer without asking the helper", async () => {
		const { service, calls, advance } = rig();
		await service.top("cpu");
		advance(1500);
		await service.top("cpu", 1);
		expect(calls).toHaveLength(1);
		advance(600);
		await service.top("cpu");
		expect(calls).toHaveLength(2);
	});

	test("the two sort orders are cached apart", async () => {
		const { service, calls } = rig();
		await service.top("cpu");
		await service.top("mem");
		expect(calls.map((c) => c.sort)).toEqual(["cpu", "mem"]);
	});

	test("callers that arrive while a call is in flight share it", async () => {
		const { service, calls, holdHelper, releaseHelper, settle } = rig();
		holdHelper();
		const all = Promise.all([
			service.top("cpu"),
			service.top("cpu"),
			service.top("cpu", 1),
		]);
		await settle();
		releaseHelper();
		await all;
		expect(calls).toHaveLength(1);
	});

	test("container ids become stack/service or the container name; unknown ids stay", async () => {
		const full = "3f9a1c0be712".padEnd(64, "0");
		const { service, containers } = rig({
			rows: [
				row(1, 9, { kind: "container", name: "3f9a1c0be712" }),
				row(2, 8, { kind: "container", name: "ffffffffffff" }),
				row(3, 7, { kind: "unit", name: "neo.service" }),
			],
		});
		containers.push({
			id: full,
			name: "whoami-web-1",
			stack: "whoami",
			service: "web",
		});
		const event = await service.top("cpu");
		expect(
			event.kind === "top" && event.top.processes.map((p) => p.scope),
		).toEqual([
			{ kind: "container", name: "whoami/web" },
			{ kind: "container", name: "ffffffffffff" },
			{ kind: "unit", name: "neo.service" },
		]);
	});

	test("a container without a stack shows its own name; a docker that fails leaves the ids", async () => {
		const full = "aaaaaaaaaaaa".padEnd(64, "1");
		const r = rig({
			rows: [row(1, 1, { kind: "container", name: "aaaaaaaaaaaa" })],
		});
		r.containers.push({ id: full, name: "loner", stack: null, service: null });
		let event = await r.service.top("cpu");
		expect(event.kind === "top" && event.top.processes[0]?.scope.name).toBe(
			"loner",
		);

		const broken = new ProcessesService({
			helper: {
				call: async () =>
					answer("cpu", [
						row(1, 1, { kind: "container", name: "aaaaaaaaaaaa" }),
					]),
			} as never,
			docker: {
				containers: async () => {
					throw new Error("socket closed");
				},
			},
			clock: () => 0,
		});
		event = await broken.top("cpu");
		expect(event.kind === "top" && event.top.processes[0]?.scope.name).toBe(
			"aaaaaaaaaaaa",
		);
	});

	test("the engine is asked for names at most every 30 s, sooner only for an id it did not know", async () => {
		let asked = 0;
		const full = "3f9a1c0be712".padEnd(64, "0");
		let now = 1_000_000;
		const service = new ProcessesService({
			helper: {
				call: async () =>
					answer("cpu", [
						row(1, 9, { kind: "container", name: "3f9a1c0be712" }),
						row(2, 8, { kind: "container", name: "ffffffffffff" }),
					]),
			} as never,
			docker: {
				containers: async () => {
					asked += 1;
					return [{ id: full, name: "w", stack: "s", service: "web" }] as never;
				},
			},
			clock: () => now,
			minGapMs: 0,
		});
		await service.top("cpu");
		expect(asked).toBe(1);
		// 2 s later: the cache answers, even though one id is unknown (too soon to ask again)
		now += 2000;
		await service.top("cpu");
		expect(asked).toBe(1);
		// 6 s later: an id the cache does not know may ask again
		now += 4000;
		await service.top("cpu");
		expect(asked).toBe(2);
		// every id known: nothing is asked until the 30 s are over
		const known = new ProcessesService({
			helper: {
				call: async () =>
					answer("cpu", [
						row(1, 9, { kind: "container", name: "3f9a1c0be712" }),
					]),
			} as never,
			docker: {
				containers: async () => {
					asked += 1;
					return [{ id: full, name: "w", stack: "s", service: "web" }] as never;
				},
			},
			clock: () => now,
			minGapMs: 0,
		});
		await known.top("cpu");
		const before = asked;
		now += 29_000;
		await known.top("cpu");
		expect(asked).toBe(before);
		now += 2000;
		await known.top("cpu");
		expect(asked).toBe(before + 1);
	});

	test("without docker the ids stay and nothing else is asked", async () => {
		const service = new ProcessesService({
			helper: {
				call: async () =>
					answer("cpu", [row(1, 1, { kind: "container", name: "abc" })]),
			} as never,
			clock: () => 0,
		});
		const event = await service.top("cpu");
		expect(event.kind === "top" && event.top.processes[0]?.scope.name).toBe(
			"abc",
		);
	});
});

describe("when the helper cannot answer", () => {
	test("with nothing to show it says what to do, in the helper's own words for UNAVAILABLE", async () => {
		const { service } = rig({
			fail: () =>
				new NeoError(
					"UNAVAILABLE",
					"neo-helper is not running (sudo systemctl status neo-helper.socket)",
				),
		});
		const event = await service.top("cpu");
		expect(event).toEqual({
			kind: "unavailable",
			message:
				"neo-helper is not running (sudo systemctl status neo-helper.socket)",
		});
	});

	test("any other error gives a fixed sentence, never the error's text", async () => {
		const { service } = rig({ fail: () => new Error("EACCES: /secret/path") });
		const event = await service.top("cpu");
		expect(event.kind).toBe("unavailable");
		expect(JSON.stringify(event)).not.toContain("/secret/path");
	});

	test("after a good answer a failure keeps the old list, marked stale", async () => {
		let failing = false;
		const { service, advance } = rig({
			fail: () => (failing ? new Error("x") : null),
		});
		const good = await service.top("cpu");
		expect(good.kind === "top" && good.stale).toBe(false);
		failing = true;
		advance(5000);
		const event = await service.top("cpu");
		expect(event.kind === "top" && event.stale).toBe(true);
		expect(event.kind === "top" && event.top.processes).toHaveLength(3);
		failing = false;
		advance(5000);
		const back = await service.top("cpu");
		expect(back.kind === "top" && back.stale).toBe(false);
	});

	test("a failure is remembered for the gap too: a helper that is down is not asked in a loop", async () => {
		const { service, calls, advance } = rig({ fail: () => new Error("x") });
		await service.top("cpu");
		await service.top("cpu");
		await service.top("cpu");
		expect(calls).toHaveLength(1);
		advance(2500);
		await service.top("cpu");
		expect(calls).toHaveLength(2);
	});
});

describe("watch", () => {
	const collect = () => {
		const events: ProcessesEvent[] = [];
		return { events, listener: (e: ProcessesEvent) => events.push(e) };
	};

	test("the first list comes at once and one more every interval, cut to the subscriber's limit", async () => {
		const r = rig();
		const a = collect();
		const b = collect();
		r.service.watch("s1", "cpu", 2, a.listener);
		await r.settle();
		r.service.watch("s2", "cpu", 1, b.listener);
		expect(a.events).toHaveLength(1);
		// the second subscriber of a running poller gets the last list immediately
		expect(b.events).toHaveLength(1);
		expect(
			a.events[0]?.kind === "top" && a.events[0].top.processes,
		).toHaveLength(2);
		expect(
			b.events[0]?.kind === "top" && b.events[0].top.processes,
		).toHaveLength(1);
		await r.fire();
		expect(a.events).toHaveLength(2);
		expect(b.events).toHaveLength(2);
		// one helper call per round however many watch
		expect(r.calls).toHaveLength(2);
	});

	test("the poller stops with its last listener and starts nothing without one", async () => {
		const r = rig();
		const a = collect();
		const b = collect();
		const stopA = r.service.watch("s1", "cpu", 5, a.listener);
		const stopB = r.service.watch("s2", "cpu", 5, b.listener);
		await r.settle();
		expect(r.service.watcherCount).toBe(2);
		stopA();
		await r.fire();
		expect(b.events).toHaveLength(2);
		stopB();
		expect(r.service.watcherCount).toBe(0);
		expect(r.pending).toHaveLength(0);
		const calls = r.calls.length;
		r.advance(60_000);
		await r.settle();
		expect(r.calls).toHaveLength(calls);
	});

	test("stopping twice counts once", async () => {
		const r = rig();
		const stop = r.service.watch("s1", "cpu", 5, collect().listener);
		stop();
		stop();
		r.service.watch("s1", "cpu", 5, collect().listener);
		r.service.watch("s1", "cpu", 5, collect().listener);
		r.service.watch("s1", "cpu", 5, collect().listener);
		expect(() =>
			r.service.watch("s1", "cpu", 5, collect().listener),
		).toThrowError(/Too many/);
	});

	test("a session may hold three, another session is not affected, and closing one frees a place", async () => {
		const r = rig();
		const stops = [1, 2, 3].map(() =>
			r.service.watch("s1", "mem", 5, collect().listener),
		);
		expect(() =>
			r.service.watch("s1", "cpu", 5, collect().listener),
		).toThrowError(expect.objectContaining({ code: "UNAVAILABLE" }));
		r.service.watch("s2", "mem", 5, collect().listener);
		stops[0]?.();
		r.service.watch("s1", "cpu", 5, collect().listener);
	});

	test("a round that finishes after the last listener left sends nothing", async () => {
		const r = rig();
		r.holdHelper();
		const a = collect();
		const stop = r.service.watch("s1", "cpu", 5, a.listener);
		await r.settle();
		stop();
		r.releaseHelper();
		await r.settle();
		expect(a.events).toEqual([]);
		expect(r.pending).toHaveLength(0);
	});

	test("an unavailable helper reaches the watcher as an event, then a list when it is back", async () => {
		let failing = true;
		const r = rig({
			fail: () =>
				failing
					? new NeoError("UNAVAILABLE", "neo-helper is not running")
					: null,
		});
		const a = collect();
		r.service.watch("s1", "cpu", 5, a.listener);
		await r.settle();
		expect(a.events[0]?.kind).toBe("unavailable");
		failing = false;
		await r.fire();
		expect(a.events[1]?.kind).toBe("top");
	});

	test("the lease fires once after the lease time and can be cancelled", async () => {
		const r = rig();
		const lease = r.service.lease();
		let expired = false;
		void lease.expired.then(() => {
			expired = true;
		});
		await r.settle();
		expect(expired).toBe(false);
		await r.fire();
		expect(expired).toBe(true);
		const second = r.service.lease();
		second.cancel();
		expect(r.pending).toHaveLength(0);
	});
});
