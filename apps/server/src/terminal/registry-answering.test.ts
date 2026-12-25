import type { RemoteSession, TerminalDriver } from "@neo/host";
import type { TargetAnswer, TerminalTarget } from "@neo/shared";
import { TerminalSession } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { terminalSession } from "../db/schema.js";
import { FORGET_WAIT_MS, TerminalRegistry } from "./registry.js";

// What the list says about how the target of a session answers: slow, not at all, or (nothing) as usual.

const open: Db[] = [];
afterEach(() => {
	for (const db of open.splice(0)) db.$client.close();
});

const VM = "claude-code";
const SERVER = "srv-0a1b2c3d";
const ID = "abcde12345";

/** One running session on `target`; its listing takes `lag` ms of the registry's clock, or waits, or fails. */
function rig(target: string, options: { blocked?: boolean } = {}) {
	const db = openDb(":memory:");
	open.push(db);
	runMigrations(db);
	db.insert(terminalSession)
		.values({
			id: ID,
			name: "work",
			target,
			user: "user",
			cwd: "/",
			createdAt: 1,
			lastActivityAt: 1,
			scrollbackLines: 100,
			number: 1,
		})
		.run();
	let now = 1_000_000;
	let release = () => {};
	const next: {
		lag: number;
		fail: boolean;
		hold: boolean;
		missing: boolean;
		has: "running" | "no-session" | "throws";
		state: "available" | "stopped";
	} = {
		lag: 0,
		fail: false,
		hold: false,
		missing: false,
		has: "running",
		state: "available",
	};
	const session: RemoteSession = {
		id: ID,
		name: `neo-${ID}`,
		createdAt: 1,
		attachedClients: 0,
		paneCommand: null,
		cwd: "/",
	};
	const driver: Partial<TerminalDriver> = {
		async targets(): Promise<TerminalTarget[]> {
			return [
				{ id: "host", label: "This host", kind: "host" },
				{ id: VM, label: VM, kind: "vm", state: next.state },
				{ id: SERVER, label: SERVER, kind: "server", state: "available" },
			];
		},
		async list(asked = "host") {
			if (asked !== target) return [];
			const { fail, lag, hold, missing } = next;
			if (hold)
				await new Promise<void>((resolve) => {
					release = resolve;
				});
			now += lag;
			if (fail) throw new Error("ssh: connection timed out");
			return missing ? [] : [session];
		},
		async has() {
			if (next.has === "throws") throw new Error("no certain answer");
			return next.has;
		},
	};
	const registry = new TerminalRegistry({
		db,
		driver: driver as TerminalDriver,
		user: "user",
		clock: () => now,
		serverBlocked: () => options.blocked === true,
	});
	const told: (TargetAnswer | undefined)[] = [];
	registry.events.on("change", (list) => told.push(list[0]?.answering));
	const round = () => registry.reconcile().catch(() => {});
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	return {
		registry,
		next,
		told,
		round,
		settle,
		release: () => release(),
		advance(ms: number) {
			now += ms;
		},
		answering: () => registry.get(ID)?.answering,
	};
}

describe.each([
	["this host", "host"],
	["a machine", VM],
])("how %s answers", (_what, target) => {
	test("as usual: nothing is said and nobody is told", async () => {
		const t = rig(target);
		t.next.lag = 4000;
		await t.round();
		expect(t.answering()).toBeUndefined();
		expect(t.told).toEqual([]);
	});

	test("slow: said after a listing of more than 5 s, gone with the next normal one", async () => {
		const t = rig(target);
		t.next.lag = 12_000;
		await t.round();
		expect(t.answering()).toEqual({ state: "slow", seconds: 12 });
		expect(t.told).toEqual([{ state: "slow", seconds: 12 }]);
		t.next.lag = 100;
		await t.round();
		expect(t.answering()).toBeUndefined();
		expect(t.told.at(-1)).toBeUndefined();
		expect(t.told).toHaveLength(2);
	});

	test("pending: said while the listing is still out, counted from its start", async () => {
		const t = rig(target);
		t.next.hold = true;
		const round = t.round();
		await t.settle();
		t.advance(4000);
		t.registry.sweep();
		expect(t.told).toEqual([]);
		t.advance(3000);
		t.registry.sweep();
		expect(t.told).toEqual([{ state: "slow", seconds: 7 }]);
		t.release();
		await round;
		// it did take that long: said until a normal answer
		expect(t.answering()).toEqual({ state: "slow", seconds: 7 });
		t.next.hold = false;
		await t.round();
		expect(t.answering()).toBeUndefined();
	});

	test("failed: not responding, asked again in 30 s, until a normal answer", async () => {
		const t = rig(target);
		t.next.fail = true;
		await t.round();
		const silent = { state: "silent", retrySeconds: 30 };
		expect(t.answering()).toEqual(silent);
		expect(t.told).toEqual([silent]);
		expect(t.registry.get(ID)?.state).toBe("running");
		// the next try is out: still not responding, however long it takes
		t.next.fail = false;
		t.next.hold = true;
		const round = t.round();
		await t.settle();
		t.advance(9000);
		expect(t.answering()).toEqual(silent);
		t.release();
		await round;
		t.next.hold = false;
		await t.round();
		expect(t.answering()).toBeUndefined();
	});

	test("no certain answer about one session is not responding too", async () => {
		const t = rig(target);
		t.next.missing = true;
		t.next.has = "throws";
		await t.round();
		expect(t.answering()).toEqual({ state: "silent", retrySeconds: 30 });
		expect(t.registry.get(ID)?.state).toBe("running");
	});

	test("an ended session carries nothing, and the list still fits its schema", async () => {
		const t = rig(target);
		t.next.lag = 8000;
		await t.round();
		expect(TerminalSession.parse(t.registry.get(ID)).answering).toEqual({
			state: "slow",
			seconds: 8,
		});
		t.next.missing = true;
		t.next.has = "no-session";
		await t.round();
		expect(t.registry.get(ID)?.state).toBe("ended");
		expect(t.answering()).toBeUndefined();
	});
});

test("a machine that is switched off is not said to be not responding", async () => {
	const t = rig(VM);
	t.next.fail = true;
	await t.round();
	t.next.state = "stopped";
	await t.round();
	expect(t.answering()).toBeUndefined();
	expect(t.told.at(-1)).toBeUndefined();
});

test("a saved server says how long neod waits, longer each time", async () => {
	const t = rig(SERVER);
	t.next.fail = true;
	await t.round();
	expect(t.answering()).toEqual({ state: "silent", retrySeconds: 30 });
	t.advance(30_000);
	await t.round();
	expect(t.answering()).toEqual({ state: "silent", retrySeconds: 60 });
	expect(t.told.at(-1)).toEqual({ state: "silent", retrySeconds: 60 });
});

test("a saved server with a refused sign-in says nothing here: its own words stand", async () => {
	const t = rig(SERVER, { blocked: true });
	await t.round();
	expect(t.answering()).toBeUndefined();
});

describe("Forget, and a target that does not answer", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	test.each([
		["a machine", VM],
		["a saved server", SERVER],
	])(
		"%s that is known not to answer is not asked again",
		async (_w, target) => {
			const t = rig(target);
			t.next.fail = true;
			await t.round();
			// a question would never come back
			t.next.hold = true;
			await t.registry.remove(ID, { forget: true });
			expect(t.registry.get(ID)).toBeUndefined();
		},
	);

	test("a saved server neod does not sign in to is not asked", async () => {
		const t = rig(SERVER, { blocked: true });
		t.next.hold = true;
		await t.registry.remove(ID, { forget: true });
		expect(t.registry.get(ID)).toBeUndefined();
	});

	test("one that says nothing for 3 s counts as not answering", async () => {
		vi.useFakeTimers();
		const t = rig(VM);
		t.next.hold = true;
		let done = false;
		const removed = t.registry.remove(ID, { forget: true }).then(() => {
			done = true;
		});
		await vi.advanceTimersByTimeAsync(FORGET_WAIT_MS - 1);
		expect(done).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		await removed;
		expect(t.registry.get(ID)).toBeUndefined();
		t.release();
	});

	test.each([
		["a slow machine", VM, 6_000, 7_000],
		["a slow saved server", SERVER, 6_000, 7_000],
		["a very slow machine", VM, 30_000, 10_000],
	])(
		"%s gets a little more than it took the last time, at most 10 s",
		async (_what, target, lag, wait) => {
			vi.useFakeTimers();
			const t = rig(target);
			t.next.lag = lag;
			await t.round();
			t.next.hold = true;
			let done = false;
			const removed = t.registry.remove(ID, { forget: true }).then(() => {
				done = true;
			});
			await vi.advanceTimersByTimeAsync(wait - 1);
			expect(done).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			await removed;
			t.release();
		},
	);

	test("a slow computer that answers after 6 s keeps its running session", async () => {
		vi.useFakeTimers();
		const t = rig(VM);
		t.next.lag = 6_000;
		await t.round();
		t.next.hold = true;
		const refused = expect(
			t.registry.remove(ID, { forget: true }),
		).rejects.toThrow(/still running there/);
		await vi.advanceTimersByTimeAsync(6_000);
		t.release();
		await refused;
		expect(t.registry.get(ID)?.state).toBe("running");
	});
});
