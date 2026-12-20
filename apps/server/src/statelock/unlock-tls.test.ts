import { describe, expect, test } from "vitest";
import {
	FIRST_RUN_MS,
	RETRY_DELAYS_MS,
	UnlockTlsSync,
	type UnlockTlsSyncDeps,
} from "./unlock-tls.js";

// The neo side of the lock page's certificate: when the helper is asked to copy it. The copy itself is tested in
// helper/statelock-tls.test.ts (that one name, never the wildcard).

interface Timer {
	fn: () => void;
	ms: number;
	cleared: boolean;
}

function setup(
	opts: {
		name?: string | null;
		results?: ({ changed: boolean; found: boolean } | Error)[];
	} = {},
) {
	const calls: string[] = [];
	const warns: { o: object; m: string }[] = [];
	const timers: Timer[] = [];
	const results = [...(opts.results ?? [{ changed: true, found: true }])];
	const deps: UnlockTlsSyncDeps = {
		sync: async (name) => {
			calls.push(name);
			const r = results.length > 1 ? results.shift() : results[0];
			if (r instanceof Error) throw r;
			return r ?? { changed: false, found: false };
		},
		panelName: () =>
			opts.name === undefined ? "neo.lab.example.com" : opts.name,
		log: { warn: (o, m) => warns.push({ o, m }) },
		setTimer: (fn, ms) => {
			const t = { fn, ms, cleared: false };
			timers.push(t);
			return t;
		},
		clearTimer: (t) => {
			(t as Timer).cleared = true;
		},
	};
	const sync = new UnlockTlsSync(deps);
	const flush = () => new Promise((r) => setTimeout(r, 0));
	const fire = async (t: Timer) => {
		t.fn();
		await flush();
	};
	return { sync, calls, warns, timers, fire, flush };
}

describe("UnlockTlsSync", () => {
	test("asks for the panel's own name and nothing else", async () => {
		const s = setup();
		expect(await s.sync.sync()).toEqual({ changed: true, found: true });
		expect(s.calls).toEqual(["neo.lab.example.com"]);
	});

	test("no gateway names yet: nothing is asked", async () => {
		const s = setup({ name: null });
		expect(await s.sync.sync()).toBeNull();
		expect(s.calls).toEqual([]);
	});

	test("a failing helper is logged by kind only and never throws", async () => {
		const s = setup({
			results: [
				new Error(
					"path /var/lib/neo-caddy/data/x says -----BEGIN PRIVATE KEY-----",
				),
			],
		});
		expect(await s.sync.sync()).toBeNull();
		expect(s.warns).toHaveLength(1);
		expect(JSON.stringify(s.warns)).not.toContain("PRIVATE");
		expect(JSON.stringify(s.warns)).not.toContain("/var/lib");
	});

	test("two calls at once run one after the other", async () => {
		const order: string[] = [];
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const sync = new UnlockTlsSync({
			sync: async () => {
				order.push("start");
				await gate;
				order.push("end");
				return { changed: false, found: true };
			},
			panelName: () => "neo.lab.example.com",
			log: { warn: () => {} },
		});
		const a = sync.sync();
		const b = sync.sync();
		await new Promise((r) => setTimeout(r, 5));
		expect(order).toEqual(["start"]);
		release();
		await Promise.all([a, b]);
		expect(order).toEqual(["start", "end", "start", "end"]);
	});

	test("start: a first copy a minute after neod starts and a daily one; stop clears both", async () => {
		const s = setup();
		s.sync.start();
		expect(s.timers.map((t) => t.ms)).toEqual([FIRST_RUN_MS, 86_400_000]);
		await s.fire(s.timers[0] as Timer);
		await s.fire(s.timers[1] as Timer);
		expect(s.calls).toHaveLength(2);
		s.sync.stop();
		expect(s.timers.every((t) => t.cleared)).toBe(true);
	});

	test("kick: tries again at growing delays until the certificate is there, then stops", async () => {
		const s = setup({
			results: [
				{ changed: false, found: false },
				{ changed: false, found: false },
				{ changed: true, found: true },
			],
		});
		s.sync.kick();
		expect(s.timers.map((t) => t.ms)).toEqual([RETRY_DELAYS_MS[0]]);
		await s.fire(s.timers[0] as Timer);
		expect(s.calls).toHaveLength(1);
		expect(s.timers.map((t) => t.ms)).toEqual([
			RETRY_DELAYS_MS[0],
			RETRY_DELAYS_MS[0],
		]);
		// the first attempt found nothing: the next one is scheduled, at the next delay
		await s.fire(s.timers[1] as Timer);
		expect(s.timers.at(-1)?.ms).toBe(RETRY_DELAYS_MS[1]);
		await s.fire(s.timers.at(-1) as Timer);
		expect(s.calls).toHaveLength(3);
		const count = s.timers.length;
		await s.flush();
		expect(s.timers).toHaveLength(count); // found: nothing more is scheduled
	});

	test("kick gives up after the last delay", async () => {
		const s = setup({ results: [{ changed: false, found: false }] });
		s.sync.kick();
		for (let i = 0; i < 20 && s.timers.some((t) => !t.cleared); i++) {
			const pending = s.timers.filter((t) => !t.cleared);
			const t = pending[pending.length - 1] as Timer;
			t.cleared = true;
			await s.fire(t);
		}
		expect(s.calls.length).toBe(RETRY_DELAYS_MS.length + 1);
	});

	test("a second kick (the next Caddy apply) replaces the chain before it: one chain at a time (review M8)", async () => {
		const s = setup({ results: [{ changed: false, found: false }] });
		s.sync.kick();
		const first = s.timers[0] as Timer;
		s.sync.kick();
		expect(first.cleared).toBe(true);
		const second = s.timers[1] as Timer;
		expect(second.cleared).toBe(false);
		// even if the first timer's callback still runs (it was already due), it does nothing
		await s.fire(first);
		expect(s.calls).toHaveLength(0);
		await s.fire(second);
		expect(s.calls).toHaveLength(1);
		// only one retry is waiting
		expect(s.timers.filter((t) => !t.cleared && t !== second)).toHaveLength(1);
		// a third kick while that retry waits clears it too
		const waiting = s.timers.filter(
			(t) => !t.cleared && t !== second,
		)[0] as Timer;
		s.sync.kick();
		expect(waiting.cleared).toBe(true);
		await s.fire(waiting);
		expect(s.calls).toHaveLength(1);
	});

	test("after stop a kick does nothing", async () => {
		const s = setup();
		s.sync.stop();
		s.sync.kick();
		expect(s.timers).toHaveLength(0);
	});
});
