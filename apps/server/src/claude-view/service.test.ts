import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
	ClaudeReadOptions,
	RunScriptOptions,
	TerminalDriver,
} from "@neo/host";
import { describe, expect, it, vi } from "vitest";
import { BridgeInbox } from "./bridge/inbox.js";
import type { PollRequest } from "./bridge/protocol.js";
import type { EventHub } from "./events.js";
import { MOD_VERSION } from "./mod/hooks/register.js";
import type { HookLiveState, SpoolEvent } from "./plugin/spool.js";
import { ROSTER_SCRIPT, Roster } from "./roster.js";
import { ClaudeViewService, type Timers } from "./service.js";
import type { SnapshotMessage, ViewMessage } from "./wire.js";

const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const A = "11111111-1111-4111-8111-111111111111";
const PATH = `.claude/projects/-work-demo/${A}.jsonl`;

const probeOut = (id: string) =>
	[
		"pane 100",
		`reg ${JSON.stringify({ pid: 102, sessionId: id, cwd: "/work/demo", startedAt: 1, status: "idle", version: "2.1.349" })}`,
		"ps 100 1",
		"ps 102 100",
		"end",
		"",
	].join("\n");

/** Manual timers: `run(ms)` moves the clock and fires what is due, letting promises settle between callbacks. */
function fakeTimers() {
	let now = 0;
	let nextId = 1;
	const pending = new Map<number, { at: number; fn: () => void }>();
	const delays: number[] = [];
	const settle = async () => {
		for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
	};
	const timers: Timers = {
		setTimeout(fn, ms) {
			const id = nextId++;
			delays.push(ms);
			pending.set(id, { at: now + ms, fn });
			return id;
		},
		clearTimeout(handle) {
			pending.delete(handle as number);
		},
	};
	return {
		timers,
		delays,
		get pending() {
			return pending.size;
		},
		async run(ms: number) {
			const target = now + ms;
			for (;;) {
				const due = [...pending.entries()]
					.filter(([, t]) => t.at <= target)
					.sort((a, b) => a[1].at - b[1].at)[0];
				if (!due) break;
				pending.delete(due[0]);
				now = due[1].at;
				due[1].fn();
				await settle();
			}
			now = target;
			await settle();
		},
	};
}

/** What the roster script answers for the one neo pane `abcdefghij` (pane process 100, Claude 102 below it). */
const rosterOut = (id: string, panes = ["abcdefghij"]) =>
	[
		...panes.map((p, i) => `tpane neo-${p} ${100 + i * 10} %${i + 1} 4242`),
		`reg ${JSON.stringify({ pid: 102, sessionId: id, cwd: "/work/demo", startedAt: 1, status: "idle", version: "2.1.349" })}`,
		...panes.flatMap((_, i) => [
			`ps ${100 + i * 10} 1`,
			...(i === 0 ? ["ps 102 100"] : []),
		]),
		"end",
		"",
	].join("\n");

function fakeDriver(options: { failProbes?: number } = {}) {
	let session = A;
	let file = readFileSync(join(dir, "session-basic.jsonl"));
	let failProbes = options.failProbes ?? 0;
	const runScript = vi.fn(async (o: RunScriptOptions) => {
		if (failProbes > 0) {
			failProbes -= 1;
			throw new Error("ssh: no route");
		}
		return {
			code: 0,
			stdout:
				o.script === ROSTER_SCRIPT ? rosterOut(session) : probeOut(session),
			stderr: "",
		};
	});
	const readClaudeTranscript = vi.fn(async (o: ClaudeReadOptions) => {
		const start = o.fromEnd ? Math.max(0, file.length - o.maxBytes) : o.from;
		return {
			ino: "1",
			size: file.length,
			start,
			bytes: Buffer.from(file.subarray(start, start + o.maxBytes)),
		};
	});
	const driver: Pick<TerminalDriver, "runScript" | "readClaudeTranscript"> = {
		runScript,
		readClaudeTranscript,
	};
	return {
		driver,
		runScript,
		readClaudeTranscript,
		/** Which Claude session the pane runs from now on (`/clear` starts a new one). */
		setSession(id: string) {
			session = id;
		},
		append(text: string) {
			file = Buffer.concat([file, Buffer.from(text)]);
		},
		fromEndReads: () =>
			readClaudeTranscript.mock.calls.filter(([o]) => o.fromEnd).length,
	};
}

const userLine = (n: number) =>
	`${JSON.stringify({ type: "user", uuid: `n-${n}`, message: { role: "user", content: `line ${n}` }, promptSource: "typed", origin: { kind: "human" } })}\n`;

/** An EventHub-shaped object: it records the links held and lets a test emit events. */
function fakeHub() {
	const held: string[] = [];
	const released: string[] = [];
	const listeners = new Map<string, Set<(event: SpoolEvent) => void>>();
	const states = new Map<string, HookLiveState>();
	const hub = {
		acquire: vi.fn((target: string) => {
			held.push(target);
			return () => {
				released.push(target);
			};
		}),
		subscribe: vi.fn(
			(target: string, listener: (event: SpoolEvent) => void) => {
				const set = listeners.get(target) ?? new Set();
				set.add(listener);
				listeners.set(target, set);
				return () => {
					set.delete(listener);
				};
			},
		),
		hookState: vi.fn((target: string, id: string) =>
			states.get(`${target}\0${id}`),
		),
	};
	return {
		hub: hub as unknown as EventHub,
		spy: hub,
		held,
		released,
		states,
		listening: (target: string) => listeners.get(target)?.size ?? 0,
		emit(target: string, event: SpoolEvent) {
			for (const l of [...(listeners.get(target) ?? [])]) l(event);
		},
	};
}

function setup(
	options: {
		failProbes?: number;
		events?: EventHub;
		bridge?: BridgeInbox;
		now?: () => number;
	} = {},
) {
	const t = fakeTimers();
	const d = fakeDriver(options);
	const clock = { now: 0 };
	const svc = new ClaudeViewService({
		driver: () => d.driver,
		timers: t.timers,
		roster: new Roster({
			run: () => d.runScript,
			clock: () => clock.now,
		}),
		...(options.events ? { events: options.events } : {}),
		...(options.bridge ? { bridge: options.bridge } : {}),
		...(options.now ? { now: options.now } : {}),
	});
	return { t, d, svc, clock };
}

describe("ClaudeViewService", () => {
	it("shares one follower between viewers of the same session and sends each a snapshot first", async () => {
		const { d, svc } = setup();
		const [h1, h2] = await Promise.all([
			svc.open("host", "abcdefghij"),
			svc.open("host", "abcdefghij"),
		]);
		expect(svc.followers).toBe(1);
		expect(d.runScript).toHaveBeenCalledTimes(1);
		expect(d.fromEndReads()).toBe(1);
		for (const h of [h1, h2]) {
			const [first] = h.drain();
			expect(first?.type).toBe("snapshot");
			expect(h.sessionId).toBe(A);
		}
		expect(h1.drain()).toEqual([]);
		svc.stop();
	});

	it("delivers appended lines to every viewer as patches", async () => {
		const { t, d, svc } = setup();
		const h1 = await svc.open("host", "abcdefghij");
		const h2 = await svc.open("host", "abcdefghij");
		h1.drain();
		h2.drain();
		const changed = vi.fn();
		h1.onChange(changed);
		d.append(userLine(1));
		await t.run(800);
		expect(changed).toHaveBeenCalled();
		for (const h of [h1, h2]) {
			const messages = h.drain();
			expect(messages).toHaveLength(1);
			expect(messages[0]).toMatchObject({ type: "patches", sessionId: A });
		}
		svc.stop();
	});

	it("polls only while a viewer is open and disposes the follower after idleMs", async () => {
		const { t, d, svc } = setup();
		const h = await svc.open("host", "abcdefghij");
		await t.run(3_000);
		const readsAtClose = d.readClaudeTranscript.mock.calls.length;
		expect(readsAtClose).toBeGreaterThan(1);
		h.close();
		await t.run(5_000);
		expect(d.readClaudeTranscript).toHaveBeenCalledTimes(readsAtClose);
		expect(svc.followers).toBe(1);
		await t.run(30_000);
		expect(svc.followers).toBe(0);
		expect(t.pending).toBe(0);
	});

	it("a reopen within idleMs reuses the follower", async () => {
		const { t, d, svc } = setup();
		const h = await svc.open("host", "abcdefghij");
		h.close();
		await t.run(10_000);
		const again = await svc.open("host", "abcdefghij");
		expect(svc.followers).toBe(1);
		expect(d.fromEndReads()).toBe(1);
		expect(again.drain()[0]?.type).toBe("snapshot");
		await t.run(60_000);
		expect(svc.followers).toBe(1);
		svc.stop();
	});

	it("refuses a seventh follower and a ninth viewer", async () => {
		const { svc } = setup();
		for (const id of [
			"aaaaaaaaaa",
			"bbbbbbbbbb",
			"cccccccccc",
			"dddddddddd",
			"eeeeeeeeee",
			"ffffffffff",
		])
			await svc.open("host", id);
		await expect(svc.open("host", "gggggggggg")).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Too many chat views are open. Close one and try again.",
		});
		for (let i = 0; i < 7; i++) await svc.open("host", "aaaaaaaaaa");
		await expect(svc.open("host", "aaaaaaaaaa")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		svc.stop();
	});

	it("a follower that nobody watches makes room for a seventh, the oldest first", async () => {
		const { t, d, svc } = setup();
		const ids = [
			"aaaaaaaaaa",
			"bbbbbbbbbb",
			"cccccccccc",
			"dddddddddd",
			"eeeeeeeeee",
			"ffffffffff",
		];
		const handles = [];
		for (const id of ids) handles.push(await svc.open("host", id));
		handles[1]?.close();
		handles[3]?.close();
		await t.run(1_000);
		const seventh = await svc.open("host", "gggggggggg");
		expect(svc.followers).toBe(6);
		// the oldest idle one (b) is gone, the other idle one (d) is still there for a quick return
		const reads = d.fromEndReads();
		const again = await svc.open("host", "dddddddddd");
		expect(svc.followers).toBe(6);
		expect(d.fromEndReads()).toBe(reads);
		// nobody is idle now: an eighth is refused as before
		await expect(svc.open("host", "bbbbbbbbbb")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		again.close();
		seventh.close();
		svc.stop();
	});

	it("refuses an id that is not a terminal session id", async () => {
		const { svc } = setup();
		await expect(svc.open("host", "../etc")).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(svc.history("host", "ABC", A, "f:1")).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	it("drops a slow viewer's queue past maxQueued and gives a fresh snapshot instead", async () => {
		const { t, d, svc } = setup();
		const slow = await svc.open("host", "abcdefghij");
		slow.drain();
		for (let i = 0; i < 250; i++) {
			d.append(userLine(i));
			await t.run(750);
		}
		const messages = slow.drain();
		expect(messages).toHaveLength(1);
		const snapshot = messages[0] as SnapshotMessage;
		expect(snapshot.type).toBe("snapshot");
		expect(snapshot.items.some((i) => i.id === "n-249")).toBe(true);
		expect(slow.drain()).toEqual([]);
		svc.stop();
	});

	it("asks a saved server less often than a machine, and reads early after a hook event", async () => {
		const events = fakeHub();
		const { t, d, svc } = setup({ events: events.hub });
		const target = "srv-0a1b2c3d";
		const view = await svc.open(target, "abcdefghij");
		const reads = d.readClaudeTranscript.mock.calls.length;
		// Claude waits for a prompt: the next read is ten seconds away, the looks further
		await t.run(9_000);
		expect(d.readClaudeTranscript.mock.calls).toHaveLength(reads);
		await t.run(1_000);
		expect(d.readClaudeTranscript.mock.calls.length).toBeGreaterThan(reads);
		expect([...new Set(t.delays)].sort((a, b) => a - b)).toEqual([
			10_000, 15_000,
		]);
		events.emit(target, {
			event: "UserPromptSubmit",
			session: A,
			at: 1,
		} as SpoolEvent);
		expect(t.delays.at(-1)).toBe(500);
		// and after something was typed there, without waiting for an event
		await t.run(500);
		const armed = t.delays.length;
		svc.watchDelivery(
			target,
			"abcdefghij",
			{ sendId: "s1", text: "hello" },
			() => {},
		);
		expect(t.delays.slice(armed)).toEqual([500]);
		view.close();
		// nobody watches: nothing more is asked
		const asked = d.runScript.mock.calls.length;
		await t.run(20_000);
		expect(d.runScript.mock.calls).toHaveLength(asked);
		svc.stop();
	});

	it("backs off after failures and resets after a success", async () => {
		const { t, svc } = setup({ failProbes: 3 });
		await svc.open("host", "abcdefghij");
		// the probe at open failed: the probe loop waits twice the interval, then 4x, then the cap
		await t.run(4_000);
		await t.run(8_000);
		await t.run(10_000);
		await t.run(2_000);
		// the poll loop (750) and the scan loop (3 000, its own test) are not under test here
		const probeDelays = t.delays.filter((ms) => ms !== 750 && ms !== 3_000);
		expect(probeDelays.slice(0, 5)).toEqual([
			4_000, 8_000, 10_000, 2_000, 2_000,
		]);
		svc.stop();
	});

	it("probe answers present and state without starting a follower", async () => {
		const { d, svc, clock } = setup();
		await expect(svc.probe("host", "abcdefghij")).resolves.toEqual({
			present: true,
			state: "idle",
		});
		expect(svc.followers).toBe(0);
		clock.now += 10_000;
		d.runScript.mockResolvedValueOnce({
			code: 0,
			stdout: "tpane neo-abcdefghij 100 %1 4242\nps 100 1\nend\n",
			stderr: "",
		});
		await expect(svc.probe("host", "abcdefghij")).resolves.toEqual({
			present: false,
			state: "none",
		});
		d.runScript.mockRejectedValueOnce(new Error("ssh: no route"));
		await expect(svc.probe("dev-box", "abcdefghij")).resolves.toEqual({
			present: false,
			state: "unreachable",
		});
		expect(svc.followers).toBe(0);
	});

	it("probe answers from the open follower without ssh", async () => {
		const { d, svc } = setup();
		await svc.open("host", "abcdefghij");
		const calls = d.runScript.mock.calls.length;
		await expect(svc.probe("host", "abcdefghij")).resolves.toMatchObject({
			present: true,
			state: "idle",
		});
		expect(d.runScript.mock.calls.length).toBe(calls);
		svc.stop();
	});

	it("probes of many tabs of one machine share one roster run", async () => {
		const { d, svc } = setup();
		const answers = await Promise.all(
			["abcdefghij", "bcdefghijk", "cdefghijkl"].map((id) =>
				svc.probe("host", id),
			),
		);
		expect(answers).toHaveLength(3);
		const rosters = d.runScript.mock.calls.filter(
			([o]) => o.script === ROSTER_SCRIPT,
		);
		expect(rosters).toHaveLength(1);
		expect(d.runScript).toHaveBeenCalledTimes(1);
		// the first tab is a neo pane with Claude, the others are not neo sessions of this machine
		expect(answers.map((a) => a.present)).toEqual([true, false, false]);
	});

	it("watched is true only while a viewer is open", async () => {
		const { svc } = setup();
		expect(svc.watched("host", "abcdefghij")).toBe(false);
		const h = await svc.open("host", "abcdefghij");
		expect(svc.watched("host", "abcdefghij")).toBe(true);
		expect(svc.watched("dev-box", "abcdefghij")).toBe(false);
		h.close();
		expect(svc.watched("host", "abcdefghij")).toBe(false);
		svc.stop();
	});

	it("probe asks the open follower instead of running another ssh, and probes at once share one", async () => {
		const { d, svc } = setup();
		const [first, second] = await Promise.all([
			svc.probe("host", "abcdefghij"),
			svc.probe("host", "abcdefghij"),
		]);
		expect(first).toEqual(second);
		expect(d.runScript).toHaveBeenCalledTimes(1);
		await svc.open("host", "abcdefghij");
		expect(d.runScript).toHaveBeenCalledTimes(2);
		await expect(svc.probe("host", "abcdefghij")).resolves.toEqual({
			present: true,
			state: "idle",
		});
		expect(d.runScript).toHaveBeenCalledTimes(2);
		svc.stop();
	});

	it("refuses a second history call while one is pending", async () => {
		const { d, svc } = setup();
		await svc.open("host", "abcdefghij");
		const real = d.readClaudeTranscript.getMockImplementation();
		let release: () => void = () => {};
		d.readClaudeTranscript.mockImplementationOnce(async (o) => {
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return (real as NonNullable<typeof real>)(o);
		});
		const pending = svc.history("host", "abcdefghij", A, "f:200");
		await expect(
			svc.history("host", "abcdefghij", A, "f:100"),
		).rejects.toMatchObject({ code: "CONFLICT" });
		release();
		await expect(pending).resolves.toMatchObject({ sessionId: A });
		await expect(
			svc.history("host", "abcdefghij", A, "f:100"),
		).resolves.toMatchObject({ sessionId: A });
		svc.stop();
	});

	it("history needs an open follower", async () => {
		const { svc } = setup();
		await expect(
			svc.history("host", "abcdefghij", A, "f:10"),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "Open the chat view first",
		});
		await svc.open("host", "abcdefghij");
		await expect(
			svc.history("host", "abcdefghij", A, "f:0"),
		).resolves.toMatchObject({ sessionId: A });
		svc.stop();
	});

	it("stop clears every timer and follower", async () => {
		const { t, svc } = setup();
		await svc.open("host", "abcdefghij");
		await svc.open("host", "bbbbbbbbbb");
		expect(svc.followers).toBe(2);
		svc.stop();
		expect(svc.followers).toBe(0);
		expect(t.pending).toBe(0);
		await t.run(60_000);
		expect(t.pending).toBe(0);
	});

	it("passes undefined as the driver target for the host and the machine name otherwise", async () => {
		const { d, svc } = setup();
		await svc.open("host", "abcdefghij");
		expect(d.runScript.mock.calls[0]?.[0].target).toBeUndefined();
		expect(d.readClaudeTranscript.mock.calls[0]?.[0].target).toBeUndefined();
		d.runScript.mockClear();
		d.readClaudeTranscript.mockClear();
		await svc.open("dev-box", "abcdefghij");
		expect(d.runScript.mock.calls[0]?.[0].target).toBe("dev-box");
		expect(d.readClaudeTranscript.mock.calls[0]?.[0].target).toBe("dev-box");
		expect(d.readClaudeTranscript.mock.calls[0]?.[0].path).toBe(PATH);
		svc.stop();
	});

	it("says it is unavailable when the driver cannot read transcripts", async () => {
		const svc = new ClaudeViewService({ driver: () => ({}) });
		await expect(svc.open("host", "abcdefghij")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		await expect(svc.probe("host", "abcdefghij")).resolves.toEqual({
			present: false,
			state: "unreachable",
		});
	});

	it("closing a handle twice is harmless and a closed handle gets nothing more", async () => {
		const { t, d, svc } = setup();
		const h = await svc.open("host", "abcdefghij");
		const h2 = await svc.open("host", "abcdefghij");
		h.drain();
		h2.drain();
		h.close();
		h.close();
		d.append(userLine(1));
		await t.run(800);
		expect(h.drain()).toEqual([]);
		expect(h2.drain()).toHaveLength(1);
		svc.stop();
	});
});

describe("ClaudeViewService with an event hub", () => {
	const waiting = (id: string): HookLiveState => ({
		session: id,
		status: "waiting",
		waitingFor: "permission prompt",
		pausedForBackground: false,
		agents: [],
		lastEvent: "PermissionRequest",
		updatedAt: Date.now() / 1000,
	});

	it("holds the machine's link while a follower of it lives, released after idleMs", async () => {
		const h = fakeHub();
		const { t, svc } = setup({ events: h.hub });
		const handle = await svc.open("host", "abcdefghij");
		expect(h.held).toEqual(["host"]);
		expect(h.listening("host")).toBe(1);
		// a second viewer of the same follower does not take a second link
		const second = await svc.open("host", "abcdefghij");
		expect(h.held).toEqual(["host"]);
		handle.close();
		second.close();
		await t.run(29_000);
		expect(h.released).toEqual([]);
		await t.run(1_500);
		expect(h.released).toEqual(["host"]);
		expect(h.listening("host")).toBe(0);
		expect(svc.followers).toBe(0);
	});

	it("takes one link per follower, of its own machine", async () => {
		const h = fakeHub();
		const { svc } = setup({ events: h.hub });
		await svc.open("host", "abcdefghij");
		await svc.open("dev-box", "abcdefghij");
		expect(h.held.sort()).toEqual(["dev-box", "host"]);
		svc.stop();
		expect(h.released.sort()).toEqual(["dev-box", "host"]);
	});

	it("hands every event of its machine to the follower and polls soon after an event of its session", async () => {
		const h = fakeHub();
		const { t, d, svc } = setup({ events: h.hub });
		const handle = await svc.open("host", "abcdefghij");
		handle.drain();
		await t.run(800); // a normal tick has just run: the next one is 750 ms away
		h.states.set(`host\0${A}`, waiting(A));
		h.emit("host", {
			event: "PermissionRequest",
			at: Date.now() / 1000,
			session: A,
		});
		await t.run(0);
		expect(handle.drain()).toEqual([
			expect.objectContaining({
				type: "status",
				status: expect.objectContaining({
					state: "waiting",
					waitingFor: "permission prompt",
				}),
			}),
		]);
		const reads = d.readClaudeTranscript.mock.calls.length;
		d.append(userLine(1));
		await t.run(99);
		expect(d.readClaudeTranscript.mock.calls.length).toBe(reads);
		await t.run(1);
		expect(d.readClaudeTranscript.mock.calls.length).toBeGreaterThan(reads);
		expect(handle.drain()[0]).toMatchObject({ type: "patches" });
		// the normal rhythm goes on afterwards
		d.append(userLine(2));
		await t.run(749);
		expect(handle.drain()).toEqual([]);
		await t.run(1);
		expect(handle.drain()[0]).toMatchObject({ type: "patches" });
		svc.stop();
	});

	it("a steady stream of events brings the read forward but never pushes it out", async () => {
		const h = fakeHub();
		const { t, d, svc } = setup({ events: h.hub });
		const handle = await svc.open("host", "abcdefghij");
		handle.drain();
		await t.run(800);
		const emit = () =>
			h.emit("host", {
				event: "PreToolUse",
				at: Date.now() / 1000,
				session: A,
			});
		const reads = () => d.readClaudeTranscript.mock.calls.length;
		const before = reads();
		// events every 50 ms: the first one's read is due 100 ms after it, whatever comes after
		emit();
		await t.run(50);
		emit();
		await t.run(50);
		expect(reads()).toBeGreaterThan(before);
		// and over two seconds of events there is a read at least every 750 ms (the old code read none)
		const marks: number[] = [];
		for (let i = 0; i < 40; i++) {
			const at = reads();
			emit();
			await t.run(50);
			marks.push(reads() - at);
		}
		const quiet = marks.reduce((longest, n) => (n === 0 ? longest + 1 : 0), 0);
		expect(marks.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(8);
		expect(quiet).toBeLessThan(750 / 50);
		svc.stop();
	});

	it("events do not bring a failing read forward: the backoff stays", async () => {
		const h = fakeHub();
		const { t, d, svc } = setup({ events: h.hub });
		const handle = await svc.open("host", "abcdefghij");
		handle.drain();
		await t.run(800);
		d.readClaudeTranscript.mockRejectedValue(new Error("ssh: no route"));
		await t.run(10_000);
		const before = d.readClaudeTranscript.mock.calls.length;
		for (let i = 0; i < 40; i++) {
			h.emit("host", {
				event: "PreToolUse",
				at: Date.now() / 1000,
				session: A,
			});
			await t.run(50);
		}
		// 2 s of events: the few tries of the backoff, not one every 100 ms
		expect(
			d.readClaudeTranscript.mock.calls.length - before,
		).toBeLessThanOrEqual(3);
		svc.stop();
	});

	it("events of another machine or another session do not poll early", async () => {
		const h = fakeHub();
		const { t, d, svc } = setup({ events: h.hub });
		const handle = await svc.open("host", "abcdefghij");
		handle.drain();
		await t.run(800);
		const reads = d.readClaudeTranscript.mock.calls.length;
		d.append(userLine(1));
		h.emit("dev-box", { event: "Stop", at: 1, session: A });
		h.emit("host", {
			event: "Stop",
			at: 1,
			session: "99999999-9999-4999-8999-999999999999",
		});
		await t.run(100);
		expect(d.readClaudeTranscript.mock.calls.length).toBe(reads);
		svc.stop();
	});

	it("works without a hub exactly as before the hub", async () => {
		const { t, d, svc } = setup();
		const handle = await svc.open("host", "abcdefghij");
		handle.drain();
		d.append(userLine(1));
		await t.run(800);
		expect(handle.drain()[0]).toMatchObject({ type: "patches" });
		svc.stop();
	});
});

const B = "22222222-2222-4222-8222-222222222222";

describe("ClaudeViewService with the bridge", () => {
	const clock = { now: 1_000_000 };
	const poll = (inbox: BridgeInbox, over: Partial<PollRequest> = {}) =>
		inbox.poll("host", {
			v: 1,
			session: A,
			state: "idle",
			paused: false,
			acks: [],
			mod: MOD_VERSION,
			...over,
		});
	const newInbox = () => {
		clock.now = 1_000_000;
		return new BridgeInbox({ now: () => clock.now });
	};
	const send = (inbox: BridgeInbox, session: string, text = "hello") =>
		inbox.enqueue(
			{ target: "host", claudeSession: session },
			{
				kind: "prompt",
				text,
				clientId: `c-${Math.random()}`,
				owner: "login1",
				audit: {},
			},
		);
	const statuses = (messages: ViewMessage[]) =>
		messages.flatMap((m) => (m.type === "status" ? [m.status] : []));
	const sendsOf = (messages: ViewMessage[]) =>
		messages.flatMap((m) => (m.type === "sends" ? [m] : []));

	it("tells the viewers whether a mod sends for the session", async () => {
		const inbox = newInbox();
		const { t, svc } = setup({ bridge: inbox });
		const handle = await svc.open("host", "abcdefghij");
		const [snapshot] = handle.drain();
		expect((snapshot as SnapshotMessage).status.sender).toEqual({
			kind: "none",
		});
		poll(inbox);
		expect(statuses(handle.drain()).at(-1)?.sender).toEqual({
			kind: "mod",
			paused: false,
			modVersion: MOD_VERSION,
		});
		clock.now += 10_001;
		await t.run(2_000);
		expect(statuses(handle.drain()).at(-1)?.sender).toEqual({ kind: "none" });
		svc.stop();
	});

	it("says a paused mod is paused and an old one outdated", async () => {
		const inbox = newInbox();
		const { svc } = setup({ bridge: inbox });
		const handle = await svc.open("host", "abcdefghij");
		handle.drain();
		poll(inbox, { mod: "0.1.0", paused: true });
		expect(statuses(handle.drain()).at(-1)?.sender).toEqual({
			kind: "mod",
			paused: true,
			modVersion: "0.1.0",
			outdated: true,
		});
		svc.stop();
	});

	it("streams the session's sends to its viewers and only to them", async () => {
		const inbox = newInbox();
		const { svc } = setup({ bridge: inbox });
		const mine = await svc.open("host", "abcdefghij");
		const other = await svc.open("host", "klmnopqrst");
		mine.drain();
		other.drain();
		poll(inbox);
		mine.drain();
		other.drain();
		send(inbox, A);
		const got = sendsOf(mine.drain());
		expect(got.at(-1)).toMatchObject({
			type: "sends",
			sessionId: A,
			sends: [{ state: "queued", kind: "prompt", preview: "hello" }],
		});
		// a viewer of another machine's terminal gets nothing
		const other2 = await svc.open("machine-2", "abcdefghij");
		other2.drain();
		send(inbox, A, "again");
		expect(sendsOf(other2.drain())).toEqual([]);
		svc.stop();
	});

	it("a snapshot is followed by the sends of the session", async () => {
		const inbox = newInbox();
		poll(inbox);
		send(inbox, A);
		const { svc } = setup({ bridge: inbox });
		const handle = await svc.open("host", "abcdefghij");
		const [first, second] = handle.drain();
		expect(first?.type).toBe("snapshot");
		expect(second).toMatchObject({
			type: "sends",
			sessionId: A,
			sends: [{ state: "queued" }],
		});
		svc.stop();
	});

	it("a slow viewer's fresh snapshot comes with the sends", async () => {
		const inbox = newInbox();
		poll(inbox);
		const t = fakeTimers();
		const d = fakeDriver();
		const svc = new ClaudeViewService({
			driver: () => d.driver,
			timers: t.timers,
			bridge: inbox,
			limits: { maxQueued: 3 },
		});
		const handle = await svc.open("host", "abcdefghij");
		handle.drain();
		for (let i = 0; i < 5; i++) send(inbox, A, `m${i}`);
		const drained = handle.drain();
		expect(drained[0]?.type).toBe("snapshot");
		expect(drained[1]).toMatchObject({ type: "sends" });
		svc.stop();
	});

	it("a /clear switch supersedes what waited for the old session", async () => {
		const inbox = newInbox();
		const { t, d, svc } = setup({ bridge: inbox });
		const handle = await svc.open("host", "abcdefghij");
		handle.drain();
		poll(inbox);
		send(inbox, A, "waits");
		handle.drain();
		d.setSession(B);
		await t.run(2_100);
		expect(
			inbox.sends({ target: "host", claudeSession: A }).map((s) => s.state),
		).toEqual(["superseded"]);
		const drained = handle.drain();
		expect(
			drained.some((m) => m.type === "snapshot" && m.sessionId === B),
		).toBe(true);
		// a later send for B arrives under B
		poll(inbox, { session: B });
		send(inbox, B, "for b");
		expect(sendsOf(handle.drain()).at(-1)).toMatchObject({
			sessionId: B,
			sends: [{ preview: "for b" }],
		});
		svc.stop();
	});

	it("never sends a sends message over MESSAGE_BYTES", async () => {
		const inbox = newInbox();
		const { svc } = setup({ bridge: inbox });
		const handle = await svc.open("host", "abcdefghij");
		handle.drain();
		poll(inbox);
		// the most the inbox lets wait, each a long preview made of characters JSON blows up (control characters)
		for (let i = 0; i < 10; i++) send(inbox, A, "\u0001".repeat(2_000));
		const messages = sendsOf(handle.drain());
		expect(messages.length).toBeGreaterThan(0);
		for (const m of messages)
			expect(Buffer.byteLength(JSON.stringify(m))).toBeLessThanOrEqual(
				512 * 1024,
			);
		svc.stop();
	});
});

describe("fitSends", () => {
	it("shrinks outputs, then previews, then drops the oldest messages", async () => {
		const { fitSends } = await import("./service.js");
		const view = (i: number) => ({
			id: `s_${i}`,
			kind: "command" as const,
			source: "mod" as const,
			state: "ran" as const,
			preview: "\u0001".repeat(2_000),
			output: "\u0002".repeat(8_000),
			queuedAt: i,
		});
		const sends = Array.from({ length: 20 }, (_, i) => view(i));
		const fitted = fitSends(A, sends);
		expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(
			512 * 1024,
		);
		// the newest message is the one the owner waits for
		if (fitted.type === "sends") expect(fitted.sends.at(-1)?.id).toBe("s_19");
		// small lists pass unchanged
		expect(fitSends(A, [view(1)])).toMatchObject({
			sends: [{ output: "\u0002".repeat(8_000) }],
		});
	});
});

describe("ClaudeViewService delivery watches", () => {
	const lineOf = (text: string) =>
		`${JSON.stringify({ type: "user", uuid: `d-${text.length}`, message: { role: "user", content: text }, promptSource: "typed", origin: { kind: "human" } })}\n`;

	it("watchDelivery reports the update and needs an open view", async () => {
		const clock = { now: 5_000_000 };
		const { t, d, svc } = setup({ now: () => clock.now });
		expect(() =>
			svc.watchDelivery(
				"host",
				"abcdefghij",
				{ sendId: "s1", text: "hi" },
				() => {},
			),
		).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
		const handle = await svc.open("host", "abcdefghij");
		handle.drain();
		const updates: unknown[] = [];
		svc.watchDelivery(
			"host",
			"abcdefghij",
			{ sendId: "s1", text: "hello there" },
			(u) => updates.push(u),
		);
		d.append(lineOf("hello there"));
		await t.run(800);
		expect(updates).toEqual([{ sendId: "s1", outcome: "delivered" }]);
		// once only
		d.append(lineOf("hello there"));
		await t.run(800);
		expect(updates).toHaveLength(1);
		svc.stop();
	});

	it("a watch whose record never comes ends unconfirmed on the poll loop, and a cancelled one says nothing", async () => {
		const clock = { now: 5_000_000 };
		const { t, svc } = setup({ now: () => clock.now });
		const handle = await svc.open("host", "abcdefghij");
		handle.drain();
		const updates: unknown[] = [];
		svc.watchDelivery(
			"host",
			"abcdefghij",
			{ sendId: "late", text: "x" },
			(u) => updates.push(u),
		);
		const cancel = svc.watchDelivery(
			"host",
			"abcdefghij",
			{ sendId: "gone", text: "y" },
			(u) => updates.push(u),
		);
		cancel();
		await t.run(800);
		expect(updates).toEqual([]);
		clock.now += 15_000;
		await t.run(800);
		expect(updates).toEqual([{ sendId: "late", outcome: "unconfirmed" }]);
		svc.stop();
	});

	it("a closed view ends its watches unconfirmed", async () => {
		const { svc } = setup();
		const handle = await svc.open("host", "abcdefghij");
		const updates: unknown[] = [];
		svc.watchDelivery("host", "abcdefghij", { sendId: "s1", text: "x" }, (u) =>
			updates.push(u),
		);
		handle.close();
		expect(updates).toEqual([{ sendId: "s1", outcome: "unconfirmed" }]);
		svc.stop();
	});

	it("a /clear watch is confirmed by the session switch before the old session is superseded", async () => {
		const inbox = new BridgeInbox({ now: () => 1_000_000 });
		const order: string[] = [];
		const original = inbox.supersede.bind(inbox);
		vi.spyOn(inbox, "supersede").mockImplementation((key) => {
			order.push(`supersede ${key.claudeSession}`);
			original(key);
		});
		const { t, d, svc } = setup({ bridge: inbox });
		const handle = await svc.open("host", "abcdefghij");
		handle.drain();
		svc.watchDelivery(
			"host",
			"abcdefghij",
			{ sendId: "clear", text: "/clear" },
			(u) => order.push(`${u.outcome} ${u.sendId}`),
		);
		svc.watchDelivery(
			"host",
			"abcdefghij",
			{ sendId: "plain", text: "hi" },
			(u) => order.push(`${u.outcome} ${u.sendId}`),
		);
		d.setSession(B);
		await t.run(2_100);
		expect(order).toEqual([
			"delivered clear",
			"unconfirmed plain",
			`supersede ${A}`,
		]);
		svc.stop();
	});

	it("live is the open view's Claude process, and the activity tells status changes and switches", async () => {
		const { t, d, svc } = setup();
		expect(svc.live("host", "abcdefghij")).toBeNull();
		const activity: string[] = [];
		const off = svc.onActivity((target, id) =>
			activity.push(`${target}:${id}`),
		);
		const handle = await svc.open("host", "abcdefghij");
		handle.drain();
		expect(svc.live("host", "abcdefghij")).toMatchObject({
			pid: 102,
			sessionId: A,
		});
		const before = activity.length;
		d.setSession(B);
		await t.run(2_100);
		expect(activity.length).toBeGreaterThan(before);
		expect(activity.every((a) => a === "host:abcdefghij")).toBe(true);
		expect(svc.live("host", "abcdefghij")?.sessionId).toBe(B);
		off();
		const after = activity.length;
		d.setSession(A);
		await t.run(2_100);
		expect(activity).toHaveLength(after);
		handle.close();
		expect(svc.live("host", "abcdefghij")).toBeNull();
		svc.stop();
	});
});

describe("ClaudeViewService sender status with a tmux route", () => {
	it("says the sender is tmux when the mod does not poll and Claude runs in the pane, and the mod when it does", async () => {
		const inbox = new BridgeInbox({ now: () => 1_000_000 });
		const { svc } = setup({ bridge: inbox });
		svc.enableTmuxRoute();
		const handle = await svc.open("host", "abcdefghij");
		const [snapshot] = handle.drain();
		expect((snapshot as SnapshotMessage).status.sender).toEqual({
			kind: "tmux",
		});
		inbox.poll("host", {
			v: 1,
			session: A,
			state: "idle",
			paused: false,
			acks: [],
			mod: MOD_VERSION,
		});
		const statuses = handle
			.drain()
			.flatMap((m) => (m.type === "status" ? [m.status] : []));
		expect(statuses.at(-1)?.sender).toMatchObject({ kind: "mod" });
		svc.stop();
	});

	it("without a wired route it stays none, and with no Claude in the pane it is none again", async () => {
		const inbox = new BridgeInbox({ now: () => 1_000_000 });
		const plain = setup({ bridge: inbox });
		const h1 = await plain.svc.open("host", "abcdefghij");
		expect((h1.drain()[0] as SnapshotMessage).status.sender).toEqual({
			kind: "none",
		});
		plain.svc.stop();
		const wired = setup({ bridge: inbox });
		wired.svc.enableTmuxRoute();
		wired.d.runScript.mockImplementation(async () => ({
			code: 0,
			stdout: "pane 100\nend\n",
			stderr: "",
		}));
		const h2 = await wired.svc.open("host", "abcdefghij");
		const first = h2.drain()[0] as SnapshotMessage;
		expect(first.status.state).toBe("none");
		expect(first.status.sender).toEqual({ kind: "none" });
		wired.svc.stop();
	});
});
