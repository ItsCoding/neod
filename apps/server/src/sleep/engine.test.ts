import { describe, expect, test } from "vitest";
import {
	type SleepEventRow,
	Sleeper,
	type SleepHost,
	type SleepRecord,
} from "./engine.js";

const MINUTE = 60_000;

/** A stack, a gateway and a clock that the test turns by hand. */
function world(
	over: Partial<SleepRecord["settings"]> = {},
	record: Partial<SleepRecord> = {},
) {
	const w = {
		at: 1_000_000,
		running: 2,
		paused: 0,
		busy: false,
		inUse: false,
		answers: true,
		eligible: true,
		reroutes: true,
		powerFails: false,
		/** The text of the error `power` throws. */
		powerError: "compose failed",
		/** `power` throws after it did its work: the job ended in a way that said failed. */
		powerFailsAfterDoing: false,
		/** What happened, in order. */
		log: [] as string[],
		events: [] as SleepEventRow[],
		/** The reason that came with an event, by position in `events`. */
		details: [] as (string | undefined)[],
		/** How often the history was read. */
		reads: 0,
		saved: null as SleepRecord | null,
		/** When set, `power` waits for `release()`. */
		gate: null as null | (() => void),
		slowPower: false,
	};
	const host: SleepHost = {
		now: () => w.at,
		busy: () => w.busy,
		containers: async () => ({ running: w.running, paused: w.paused }),
		power: async (action) => {
			w.log.push(action);
			if (w.slowPower)
				await new Promise<void>((resolve) => {
					w.gate = resolve;
				});
			if (w.powerFails) throw new Error(w.powerError);
			if (action === "stop") w.running = 0;
			if (action === "pause") [w.paused, w.running] = [w.running, 0];
			if (action === "unpause") [w.running, w.paused] = [w.paused, 0];
			if (action === "start") w.running = 2;
			if (w.powerFailsAfterDoing) throw new Error(w.powerError);
		},
		ready: async () => w.answers && w.running > 0,
		delay: async (ms) => {
			w.at += ms;
		},
		reroute: async () => {
			w.log.push(`route:${sleeper.dormant ? "waker" : "app"}`);
			return w.reroutes;
		},
		inUse: async () => w.inUse,
		eligible: async () => w.eligible,
		save: (value) => {
			w.saved = structuredClone(value);
		},
		event: (event, detail) => {
			w.events.push(event);
			w.details.push(detail);
		},
		events: (since) => {
			w.reads++;
			return w.events.filter((e) => e.at >= since);
		},
	};
	const sleeper: Sleeper = new Sleeper(
		{
			settings: {
				idleMinutes: 10,
				mode: "stop",
				readyPath: "/",
				readyTimeout: 5,
				ignorePaths: [],
				policies: {},
				...over,
			},
			state: "awake",
			stateSince: 0,
			lastActivityAt: 0,
			keepUntil: 0,
			lastError: null,
			...record,
		},
		host,
	);
	const idle = async (minutes = 10) => {
		w.at += minutes * MINUTE;
		await sleeper.tick();
		await sleeper.pending;
	};
	const asleep = async () => {
		await idle();
		expect(sleeper.record.state).toBe("asleep");
		w.log.length = 0;
	};
	const demand = (tier: "lan" | "public" = "lan") =>
		sleeper.demand("private:web", tier);
	const release = async () => {
		await new Promise((r) => setImmediate(r));
		w.gate?.();
		w.gate = null;
	};
	return { w, sleeper, idle, asleep, demand, release };
}

const names = (events: SleepEventRow[]) =>
	events.map((e) => `${e.event}:${e.tier}`);

describe("going to sleep", () => {
	test("after the idle time the routes are swapped first, then the stack is stopped", async () => {
		const { w, sleeper, idle } = world();
		await idle(9);
		expect(sleeper.record.state).toBe("awake");
		await idle(1);
		expect(w.log).toEqual(["route:waker", "stop"]);
		expect(sleeper.record.state).toBe("asleep");
		expect(w.saved?.state).toBe("asleep");
		expect(names(w.events)).toEqual(["slept:idle"]);
	});

	test("activity, a running job, a request in flight, keep-awake and ineligibility each hold it awake", async () => {
		for (const hold of ["touch", "busy", "inUse", "keep", "eligible"]) {
			const { w, sleeper, idle } = world();
			if (hold === "busy") w.busy = true;
			if (hold === "inUse") w.inUse = true;
			if (hold === "eligible") w.eligible = false;
			if (hold === "keep") sleeper.keep();
			w.at += 9 * MINUTE;
			if (hold === "touch") sleeper.touch(w.at);
			await idle(1);
			expect([hold, sleeper.record.state]).toEqual([hold, "awake"]);
			expect(w.log).toEqual([]);
		}
	});

	test("what was in use is idle only a whole idle time later", async () => {
		const { w, sleeper, idle } = world();
		w.inUse = true;
		await idle(30);
		w.inUse = false;
		await idle(9);
		expect(sleeper.record.state).toBe("awake");
		await idle(1);
		expect(sleeper.record.state).toBe("asleep");
	});

	test("a request that started before the swap keeps the stack running", async () => {
		const { w, sleeper, idle } = world();
		let asked = 0;
		Object.defineProperty(w, "inUse", { get: () => ++asked > 1 });
		await idle();
		expect(w.log).toEqual(["route:waker", "route:app"]);
		expect(sleeper.record.state).toBe("awake");
	});

	test("a gate that cannot be switched on leaves the stack running", async () => {
		const { w, sleeper, idle } = world();
		w.reroutes = false;
		await idle();
		expect(w.log).not.toContain("stop");
		expect(sleeper.record.state).toBe("awake");
		expect(sleeper.record.lastError).toMatch(/marker/);
	});

	test("a failed stop is recorded once per cause and tried again only after another idle time", async () => {
		const { w, sleeper, idle } = world();
		w.powerFails = true;
		await idle();
		expect(sleeper.record).toMatchObject({ state: "awake" });
		expect(sleeper.record.lastError).toMatch(/stop/i);
		await idle(1);
		expect(w.log.filter((l) => l === "stop")).toHaveLength(1);
		await idle(10);
		expect(w.log.filter((l) => l === "stop")).toHaveLength(2);
		expect(names(w.events)).toEqual(["sleep-failed:idle"]);
	});

	test("a stop that failed but did stop the containers is a sleep: asleep, the gate stays on, no failure", async () => {
		const { w, sleeper, idle } = world();
		w.powerFailsAfterDoing = true;
		await idle();
		expect(w.log).toEqual(["route:waker", "stop"]);
		expect(sleeper.record).toMatchObject({ state: "asleep", lastError: null });
		expect(names(w.events)).toEqual(["slept:idle"]);
	});

	test("a pause that failed but did pause the containers is a sleep as well", async () => {
		const { w, sleeper, idle } = world({ mode: "pause" });
		w.powerFailsAfterDoing = true;
		await idle();
		expect(w.paused).toBe(2);
		expect(sleeper.record).toMatchObject({ state: "asleep", lastError: null });
		expect(names(w.events)).toEqual(["slept:idle"]);
	});

	test("a stop that failed with the containers still running gives the stack back, and the reason is said", async () => {
		const { w, sleeper, idle } = world();
		w.powerFails = true;
		w.powerError =
			"The stack job (stop) failed: compose said\n  no\u0007 such   thing";
		await idle();
		expect(sleeper.record.state).toBe("awake");
		expect(w.log).toEqual(["route:waker", "stop", "route:app"]);
		expect(sleeper.record.lastError).toBe(
			"The stack did not stop: The stack job (stop) failed: compose said no such thing",
		);
		expect(names(w.events)).toEqual(["sleep-failed:idle"]);
		expect(w.details).toEqual([sleeper.record.lastError]);
	});

	test("the reason of a failed sleep is capped", async () => {
		const { w, sleeper, idle } = world();
		w.powerFails = true;
		w.powerError = "x".repeat(2000);
		await idle();
		expect(sleeper.record.lastError?.length).toBeLessThanOrEqual(260);
	});

	test("a stop whose job ended after the sleep was given up: the stack that is found stopped slept, it was not stopped from outside", async () => {
		const { w, sleeper, idle } = world();
		w.powerFails = true;
		await idle();
		expect(sleeper.record.state).toBe("awake");
		// the job that neo started goes on and stops the containers a moment later
		w.running = 0;
		w.at += 30_000;
		await sleeper.tick();
		expect(sleeper.record.state).toBe("asleep");
		expect(w.log.at(-1)).toBe("route:waker");
		expect(names(w.events)).toEqual(["sleep-failed:idle", "slept:idle"]);
		expect(sleeper.record.lastError).toBeNull();
	});

	test("a stack found stopped long after neod's own failed stop was stopped from outside", async () => {
		const { w, sleeper, idle } = world();
		w.powerFails = true;
		await idle();
		w.running = 0;
		w.at += 10 * MINUTE;
		await sleeper.tick();
		expect(sleeper.record.state).toBe("stopped");
		expect(names(w.events)).toEqual(["sleep-failed:idle", "stopped:outside"]);
	});

	test("pause mode pauses and unpauses, never stops or starts", async () => {
		const { w, sleeper, asleep, demand } = world({ mode: "pause" });
		await asleep();
		expect(w.paused).toBe(2);
		expect(await demand()).toBe(true);
		expect(w.log).toEqual(["unpause", "route:app"]);
		expect(sleeper.record.state).toBe("awake");
	});

	test("the owner's Sleep now refuses while something uses the stack", async () => {
		const { w, sleeper } = world();
		w.inUse = true;
		await expect(sleeper.sleep("owner")).rejects.toThrow(/in use/);
		w.inUse = false;
		await sleeper.sleep("owner");
		await sleeper.pending;
		expect(names(w.events)).toEqual(["slept:owner"]);
	});
});

describe("waking", () => {
	test("visitors share one start; ready means routes back and one history entry with tier and duration", async () => {
		const { w, sleeper, asleep, demand } = world();
		await asleep();
		const [a, b] = [demand("public"), demand("lan")];
		expect([await a, await b]).toEqual([true, true]);
		await sleeper.pending;
		expect(w.log).toEqual(["start", "route:app"]);
		expect(sleeper.record.state).toBe("awake");
		expect(w.events.at(-1)).toMatchObject({ event: "woke", tier: "public" });
		expect(demand()).toBe("awake");
	});

	test("a request while it is going to sleep waits for the stop and then wakes it", async () => {
		const { w, sleeper, demand, release } = world();
		w.slowPower = true;
		w.at += 10 * MINUTE;
		await sleeper.tick();
		const wake = demand();
		expect(sleeper.record.state).toBe("sleeping");
		w.slowPower = false;
		await release();
		expect(await wake).toBe(true);
		expect(w.log).toEqual(["route:waker", "stop", "start", "route:app"]);
	});

	test("a readiness timeout goes back to asleep with the reason, and the next request retries without a second start", async () => {
		const { w, sleeper, asleep, demand } = world();
		await asleep();
		w.answers = false;
		expect(await demand()).toBe(false);
		await sleeper.pending;
		expect(sleeper.record).toMatchObject({ state: "asleep" });
		expect(sleeper.record.lastError).toMatch(/answer/);
		expect(w.events.at(-1)).toMatchObject({ event: "wake-failed" });
		w.log.length = 0;
		w.answers = true;
		expect(await demand()).toBe(true);
		expect(sleeper.record).toMatchObject({ state: "awake", lastError: null });
		// the containers were already running: nothing to start
		expect(w.log).toEqual(["route:app"]);
	});

	test("an app that answers after the timeout is found by the next tick and its routes are restored", async () => {
		const { w, sleeper, asleep, demand, idle } = world();
		await asleep();
		w.answers = false;
		await demand();
		await idle(1);
		expect(sleeper.record.state).toBe("asleep");
		w.answers = true;
		w.log.length = 0;
		await idle(1);
		expect(sleeper.record).toMatchObject({ state: "awake", lastError: null });
		expect(w.log).toEqual(["route:app"]);
	});

	test("a start that fails is a failed wake", async () => {
		const { w, sleeper, asleep, demand } = world();
		await asleep();
		w.powerFails = true;
		expect(await demand()).toBe(false);
		await sleeper.pending;
		expect(sleeper.record).toMatchObject({ state: "asleep" });
		expect(sleeper.record.lastError).toMatch(/start/i);
	});

	test("twelve automatic wakes an hour, then refused and recorded once; the owner's wakes do not count", async () => {
		const { w, sleeper, asleep, demand } = world();
		await asleep();
		w.answers = false;
		for (let i = 0; i < 3; i++) {
			await sleeper.wake("private:web", "owner");
			await sleeper.pending;
		}
		for (let i = 0; i < 12; i++) {
			expect(await demand("public")).toBe(false);
			await sleeper.pending;
		}
		expect(demand("public")).toBe("limited");
		// a flood on the URL does not read the history again, until the hour has made room
		const reads = w.reads;
		for (let i = 0; i < 50; i++) expect(demand("public")).toBe("limited");
		expect(w.reads).toBe(reads);
		expect(w.events.filter((e) => e.event === "wake-refused")).toHaveLength(1);
		// the owner is never refused
		await sleeper.wake("private:web", "owner");
		await sleeper.pending;
		w.at += 61 * MINUTE;
		expect(demand("public")).toBeInstanceOf(Promise);
	});

	test("while a job holds the stack the visitor waits", async () => {
		const { w, asleep, demand } = world();
		await asleep();
		w.busy = true;
		expect(demand()).toBe("busy");
		expect(w.log).toEqual([]);
	});
});

describe("the owner and the host come first", () => {
	test("an owner stop cancels a wake: waiters give up, and the late wake changes nothing", async () => {
		const { w, sleeper, asleep, demand, release } = world();
		await asleep();
		w.slowPower = true;
		const wake = demand() as Promise<boolean>;
		const done = sleeper.external("stop", "owner");
		expect(await wake).toBe(false);
		w.slowPower = false;
		await release();
		await done(true);
		await sleeper.pending;
		expect(sleeper.record.state).toBe("stopped");
		expect(demand()).toBe("awake");
		expect(w.events.at(-1)).toMatchObject({ event: "stopped", tier: "owner" });
		expect(w.events.map((e) => e.event)).not.toContain("woke");
	});

	test("a stopped stack is left alone until it runs again, however it was started", async () => {
		const { w, sleeper, idle } = world();
		const done = sleeper.external("stop", "owner");
		w.running = 0;
		await done(true);
		await idle(60);
		expect(sleeper.record.state).toBe("stopped");
		w.running = 1;
		await idle(1);
		expect(sleeper.record.state).toBe("awake");
		expect(w.events.at(-1)).toMatchObject({
			event: "started",
			tier: "outside",
		});
	});

	test("an action that fails leaves the state as the containers are", async () => {
		const { w, sleeper, asleep } = world();
		await asleep();
		const done = sleeper.external("start", "automation");
		await done(false);
		expect(sleeper.record.state).toBe("asleep");
		expect(w.log.at(-1)).toBe("route:waker");
		const again = sleeper.external("start", "automation");
		w.running = 2;
		await again(true);
		expect(sleeper.record.state).toBe("awake");
		expect(w.events.at(-1)).toMatchObject({ tier: "automation" });
	});

	test("containers that vanish are a stop from outside, not the owner's", async () => {
		const { w, sleeper, idle } = world();
		w.running = 0;
		await idle(1);
		expect(sleeper.record.state).toBe("stopped");
		expect(names(w.events)).toEqual(["stopped:outside"]);
	});

	test("after a restart of neod a half done sleep or wake counts as asleep", () => {
		for (const state of ["sleeping", "waking"] as const) {
			const { sleeper } = world({}, { state });
			expect(sleeper.record.state).toBe("asleep");
			expect(sleeper.dormant).toBe(true);
		}
		const { sleeper, w } = world({}, { state: "awake", lastActivityAt: 0 });
		// the idle time starts again: streams that survived the restart have time to be seen
		expect(sleeper.record.lastActivityAt).toBe(w.at);
	});
});
