import { describe, expect, it, vi } from "vitest";
import type { Observation } from "./notifier.js";
import { apiErrorOfTail, NotifyLoop } from "./notify-loop.js";
import type { HookLiveState, SpoolEvent } from "./plugin/spool.js";
import { parseRoster } from "./roster.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";

/** Lets every look that is under way (they only wait for promises) finish. */
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Registry rows of one machine: `[session id, terminal id, pane, pid, status]`. */
type Row = [string, string, string, number, string, number?];
const rosterText = (rows: Row[], extra = "") =>
	[
		...rows.map(([, id, pane, pid]) => `tpane neo-${id} ${pid} ${pane} 4242`),
		...rows.map(
			([session, , , pid, status, updatedAt = 1]) =>
				`reg ${JSON.stringify({ pid: pid + 2, sessionId: session, cwd: "/work/demo", startedAt: 1, status, updatedAt, version: "2.1.353", ...(status === "waiting" ? { waitingFor: "permission prompt" } : {}) })}`,
		),
		...rows.flatMap(([, , , pid]) => [`ps ${pid} 1`, `ps ${pid + 2} ${pid}`]),
		extra,
		"end",
		"",
	]
		.filter((l) => l !== "")
		.join("\n");

function setup(
	opts: {
		machines?: string[];
		enabled?: boolean;
		transport?: "socket" | "spool" | "off";
	} = {},
) {
	let now = 1_000_000;
	let timerId = 0;
	const timers = new Map<number, { ms: number; at: number; fn: () => void }>();
	const gates = new Map<string, Promise<void>>();
	const rows = new Map<string, Row[]>();
	const failing = new Set<string>();
	const looks: string[] = [];
	const freshLooks: boolean[] = [];
	const observed: Observation[] = [];
	const gone: string[] = [];
	const hooks = new Map<string, HookLiveState>();
	const listeners = new Map<string, (event: SpoolEvent) => void>();
	const acquired: string[] = [];
	const background: string[] = [];
	const released: string[] = [];
	const reads: unknown[] = [];
	const state = {
		enabled: opts.enabled ?? true,
		transport: opts.transport ?? "spool",
		trusted: true as boolean | null,
		seen: new Set<string>(),
		sessions: [] as Array<{
			id: string;
			name: string | null;
			target: string;
			state: string;
		}>,
		tail: null as Buffer | null,
	};
	const loop = new NotifyLoop({
		notifier: {
			observe: (o) => {
				observed.push(o);
			},
			gone: (target, id) => {
				gone.push(`${target}/${id}`);
			},
			stop: vi.fn(),
		},
		roster: {
			get: async (target, options) => {
				looks.push(target);
				freshLooks.push(options?.fresh === true);
				await gates.get(target);
				if (failing.has(target)) throw new Error("unreachable");
				return parseRoster(rosterText(rows.get(target) ?? []));
			},
		},
		events: {
			acquire: (target, options) => {
				acquired.push(target);
				if (options?.background) background.push(target);
				return () => released.push(target);
			},
			pluginTrusted: () => state.trusted,
			seen: () => state.seen,
			subscribe: (target, cb) => {
				listeners.set(target, cb);
				return () => listeners.delete(target);
			},
			hookState: (_target, session) => hooks.get(session),
			transport: () => state.transport,
		},
		sessions: () => state.sessions,
		isMachine: async (target) =>
			(opts.machines ?? ["dev-box"]).includes(target),
		enabled: () => state.enabled,
		read: async (options) => {
			reads.push(options);
			return state.tail
				? { ino: "1", size: 10, start: 5, bytes: state.tail }
				: null;
		},
		clock: () => now,
		timers: {
			setTimeout: (fn, ms) => {
				const handle = ++timerId;
				timers.set(handle, { ms, at: now + ms, fn });
				return handle;
			},
			clearTimeout: (h) => {
				timers.delete(h as number);
			},
		},
	});
	const session = (id: string, target = "host", running = true) => ({
		id,
		name: `name of ${id}`,
		target,
		state: running ? "running" : "ended",
	});
	return {
		loop,
		rows,
		failing,
		looks,
		observed,
		gone,
		hooks,
		listeners,
		acquired,
		released,
		reads,
		state,
		session,
		freshLooks,
		background,
		timers,
		advance: (ms: number) => {
			now += ms;
		},
		/** Runs every timer that is waiting, then lets the looks they start finish. */
		fireTimers: async () => {
			const due = [...timers.entries()];
			for (const [handle, timer] of due) {
				timers.delete(handle);
				timer.fn();
			}
			await settled();
		},
		/** Runs the timers whose time has come on the loop's clock. */
		fireDue: async () => {
			for (const [handle, timer] of [...timers.entries()]) {
				if (timer.at > now) continue;
				timers.delete(handle);
				timer.fn();
			}
			await settled();
		},
		gates,
	};
}

const T1 = "aaaaaaaaaa";
const T2 = "bbbbbbbbbb";
const T3 = "cccccccccc";

describe("NotifyLoop", () => {
	it("polls each machine with running sessions once per 30 s and observes every pane", async () => {
		const t = setup();
		t.rows.set("host", [
			[A, T1, "%1", 100, "busy"],
			[B, T2, "%2", 200, "idle"],
		]);
		t.rows.set("dev-box", [[C, T3, "%1", 100, "waiting"]]);
		t.state.sessions = [
			t.session(T1),
			t.session(T2),
			t.session(T3, "dev-box"),
			t.session("dddddddddd", "docker-1"),
		];
		await t.loop.tick();
		expect(t.looks.sort()).toEqual(["dev-box", "host"]);
		expect(
			t.observed.map((o) => [o.target, o.terminalId, o.state, o.name]),
		).toEqual([
			["host", T1, "busy", `name of ${T1}`],
			["host", T2, "idle", `name of ${T2}`],
			["dev-box", T3, "waiting", `name of ${T3}`],
		]);
		expect(t.observed[2]?.waitingFor).toBe("permission prompt");
		expect(t.observed[0]?.claudeSession).toBe(A);
		t.advance(10_000);
		await t.loop.tick();
		expect(t.looks).toHaveLength(2);
		t.advance(21_000);
		await t.loop.tick();
		expect(t.looks).toHaveLength(4);
	});

	it("does nothing while push is not set up", async () => {
		const t = setup({ enabled: false });
		t.rows.set("host", [[A, T1, "%1", 100, "busy"]]);
		t.state.sessions = [t.session(T1)];
		await t.loop.tick();
		expect(t.looks).toEqual([]);
		expect(t.acquired).toEqual([]);
		expect(t.observed).toEqual([]);
	});

	describe("how often a machine is looked at", () => {
		const socketLoop = () => {
			const t = setup({ transport: "socket" });
			t.rows.set("host", [[A, T1, "%1", 100, "busy"]]);
			t.state.sessions = [t.session(T1)];
			return t;
		};

		it("slows the poll when the events come by socket from the trusted plugin and every session was heard from", async () => {
			const t = socketLoop();
			t.state.seen = new Set([A]);
			await t.loop.tick();
			t.advance(60_000);
			await t.loop.tick();
			expect(t.looks).toHaveLength(1);
			t.advance(61_000);
			await t.loop.tick();
			expect(t.looks).toHaveLength(2);
		});

		it("keeps the 30 s poll while a session has sent no event (Claude started before the plugin was loaded)", async () => {
			const t = socketLoop();
			await t.loop.tick();
			t.advance(31_000);
			await t.loop.tick();
			expect(t.looks).toHaveLength(2);
		});

		it("keeps the 30 s poll while the plugin on the machine is not neo's installed one", async () => {
			const t = socketLoop();
			t.state.seen = new Set([A]);
			t.state.trusted = false;
			await t.loop.tick();
			t.advance(31_000);
			await t.loop.tick();
			expect(t.looks).toHaveLength(2);
		});

		it("holds the link in the background, so a machine with events by file is read slowly", async () => {
			const t = socketLoop();
			await t.loop.tick();
			expect(t.background).toEqual(["host"]);
		});
	});

	describe("hook events", () => {
		const NEO = "/tmp/tmux-1000/neo,4242,0";
		const hook = (over: Partial<HookLiveState>): HookLiveState => ({
			session: A,
			status: "busy",
			pausedForBackground: false,
			agents: [],
			lastEvent: "Stop",
			updatedAt: 1_000,
			...over,
		});
		const started = async () => {
			const t = setup();
			t.rows.set("host", [[A, T1, "%3", 100, "idle"]]);
			t.state.sessions = [t.session(T1)];
			await t.loop.tick();
			t.observed.length = 0;
			t.looks.length = 0;
			t.freshLooks.length = 0;
			t.advance(5_000);
			return t;
		};

		it("an event of a neo pane asks for a fresh look and the push follows what the look finds", async () => {
			const t = await started();
			t.hooks.set(
				A,
				hook({
					status: "waiting",
					waitingFor: "permission prompt",
					lastEvent: "PermissionRequest",
				}),
			);
			t.listeners.get("host")?.({
				event: "PermissionRequest",
				at: 1,
				session: A,
				pane: "%3",
				tmux: NEO,
			});
			await settled();
			expect(t.freshLooks).toEqual([true]);
			expect(
				t.observed.map((o) => [o.terminalId, o.state, o.waitingFor]),
			).toEqual([[T1, "waiting", "permission prompt"]]);
			t.advance(5_000);
			t.hooks.set(A, hook({ status: "idle", failed: "rate_limit" }));
			t.rows.set("host", [[A, T1, "%3", 100, "idle"]]);
			t.listeners.get("host")?.({
				event: "StopFailure",
				at: 2,
				session: A,
				pane: "%3",
				tmux: NEO,
			});
			await settled();
			expect(t.observed.at(-1)).toMatchObject({
				state: "idle",
				failed: "rate_limit",
			});
		});

		it("a parallel tool that ends while another still waits for the owner does not turn waiting into busy", async () => {
			const t = setup();
			t.rows.set("host", [[A, T1, "%3", 100, "waiting"]]);
			t.state.sessions = [t.session(T1)];
			await t.loop.tick();
			t.observed.length = 0;
			t.advance(5_000);
			// the hook state folds a PostToolUse of the other tool into "busy", the registry still says waiting
			t.hooks.set(A, hook({ status: "busy", lastEvent: "PostToolUse" }));
			t.listeners.get("host")?.({
				event: "PostToolUse",
				at: 1_004,
				session: A,
				pane: "%3",
				tmux: NEO,
			});
			await settled();
			expect(t.observed.map((o) => o.state)).toEqual(["waiting"]);
		});

		it("events of a subagent change nothing and ask for no look, however long the main state and the last look differ", async () => {
			const t = await started();
			// the plugin says busy, the registry still says idle: a standing difference
			t.hooks.set(A, hook({ status: "busy", lastEvent: "UserPromptSubmit" }));
			for (let i = 0; i < 20; i++) {
				t.advance(2_500);
				t.listeners.get("host")?.({
					event: "PreToolUse",
					at: 2 + i,
					session: A,
					pane: "%3",
					tmux: NEO,
					agent: "a1",
				});
			}
			await settled();
			expect(t.looks).toEqual([]);
		});

		it("an event from neo's tmux server that matches no mapped session asks for a look, so a session that was just started is seen soon", async () => {
			const t = await started();
			t.rows.set("host", [
				[A, T1, "%3", 100, "idle"],
				[B, T2, "%4", 200, "waiting", 1_004],
			]);
			t.state.sessions = [t.session(T1), t.session(T2)];
			t.hooks.set(
				B,
				hook({
					session: B,
					status: "waiting",
					waitingFor: "permission prompt",
					lastEvent: "PermissionRequest",
					updatedAt: 1_004,
				}),
			);
			t.listeners.get("host")?.({
				event: "PermissionRequest",
				at: 1_004,
				session: B,
				pane: "%4",
				tmux: NEO,
			});
			await settled();
			expect(t.freshLooks).toEqual([true]);
			// the loop passes on what the look shows (waiting); whether the owner is told is the notifier's part,
			// see the test with the real notifier in exit-push-roster.test.ts
			expect(
				t.observed.filter((o) => o.terminalId === T2).map((o) => o.state),
			).toEqual(["waiting"]);
		});

		describe("events of sessions not found yet cost a machine, not a session id", () => {
			const unknown = (t: Awaited<ReturnType<typeof started>>, n: number) =>
				t.listeners.get("host")?.({
					event: "Stop",
					at: 1_000 + n,
					session: `${n.toString(16).padStart(8, "0")}-2222-4222-8222-222222222222`,
					pane: `%${100 + n}`,
					tmux: NEO,
				});

			it("5,000 events with different session ids give a burst of looks and no state that grows with the ids", async () => {
				const t = await started();
				const start = performance.now();
				for (let n = 0; n < 5_000; n++) unknown(t, n);
				const ms = performance.now() - start;
				await settled();
				expect(ms).toBeLessThan(250);
				expect(t.looks.length).toBeLessThanOrEqual(3);
				// one later look is waiting for the budget, nothing more
				expect(t.timers.size).toBeLessThanOrEqual(2);
				const before = t.looks.length;
				t.advance(10_000);
				await t.fireDue();
				expect(t.looks.length).toBeLessThanOrEqual(before + 2);
			});

			it("a flood over ten minutes costs about 6 looks a minute, as one session id would", async () => {
				const flood = async (same: boolean) => {
					const t = await started();
					for (let n = 0; n < 5_000; n++) {
						t.advance(120);
						unknown(t, same ? 1 : n);
						await t.fireDue();
					}
					return t.looks.length;
				};
				const many = await flood(false);
				const one = await flood(true);
				expect(many).toBeLessThanOrEqual(75);
				expect(many).toBeLessThanOrEqual(one + 5);
			});

			it("a session whose registry file comes late is looked for again after 2 s and 4 s, then given up", async () => {
				const t = await started();
				t.state.sessions = [t.session(T1), t.session(T2)];
				t.hooks.set(
					B,
					hook({
						session: B,
						status: "waiting",
						waitingFor: "permission prompt",
						lastEvent: "PermissionRequest",
						updatedAt: 1_004,
					}),
				);
				t.listeners.get("host")?.({
					event: "PermissionRequest",
					at: 1_004,
					session: B,
					pane: "%4",
					tmux: NEO,
				});
				await settled();
				expect(t.looks).toHaveLength(1);
				expect(t.observed.filter((o) => o.claudeSession === B)).toEqual([]);
				// the registry file appears 3 s later
				t.advance(2_000);
				await t.fireDue();
				expect(t.looks).toHaveLength(2);
				t.rows.set("host", [
					[A, T1, "%3", 100, "idle"],
					[B, T2, "%4", 200, "waiting", 1_004],
				]);
				t.advance(4_000);
				await t.fireDue();
				expect(t.looks).toHaveLength(3);
				const seen = t.observed.filter((o) => o.claudeSession === B);
				expect(seen.map((o) => [o.state, o.live])).toEqual([["waiting", true]]);
				// nothing waits any more
				t.advance(60_000);
				await t.fireDue();
				expect(t.looks).toHaveLength(3);
			});

			it("a session that appears in a later look is new, also when made-up ids filled the places of the ids waited for", async () => {
				const t = await started();
				for (let n = 0; n < 200; n++) unknown(t, n);
				await settled();
				t.state.sessions = [t.session(T1), t.session(T2)];
				t.rows.set("host", [
					[A, T1, "%3", 100, "idle"],
					[B, T2, "%4", 200, "waiting", 1_004],
				]);
				t.hooks.set(
					B,
					hook({
						session: B,
						status: "waiting",
						waitingFor: "permission prompt",
						lastEvent: "PermissionRequest",
						updatedAt: 1_004,
					}),
				);
				t.listeners.get("host")?.({
					event: "PermissionRequest",
					at: 1_004,
					session: B,
					pane: "%4",
					tmux: NEO,
				});
				// the budget is spent: the look comes when it allows
				t.advance(10_000);
				await t.fireDue();
				await settled();
				const seen = t.observed.filter((o) => o.claudeSession === B);
				expect(seen.map((o) => [o.state, o.live])).toEqual([["waiting", true]]);
				// the sessions the first look found on start are not new
				expect(
					t.observed.filter((o) => o.claudeSession === A).some((o) => o.live),
				).toBe(false);
			});

			it("the newest id waited for stays when the places are full: the oldest one goes", async () => {
				const t = await started();
				// eight sessions announce themselves and are found by the look; a ninth one's registry file comes later
				const early = Array.from({ length: 8 }, (_, n) => n);
				const terminal = (n: number) => `eeeeeeeee${n}`;
				for (const n of early) unknown(t, n);
				t.listeners.get("host")?.({
					event: "PermissionRequest",
					at: 1_100,
					session: B,
					pane: "%4",
					tmux: NEO,
				});
				const rows: Row[] = early.map((n) => [
					`${n.toString(16).padStart(8, "0")}-2222-4222-8222-222222222222`,
					terminal(n),
					`%${100 + n}`,
					1_000 + 10 * n,
					"idle",
				]);
				t.state.sessions = [
					...early.map((n) => t.session(terminal(n))),
					t.session(T2),
				];
				t.rows.set("host", rows);
				await settled();
				// the look the budget allows finds the other eight, not yet the ninth
				t.advance(10_000);
				await t.fireDue();
				expect(t.observed.some((o) => o.claudeSession === B)).toBe(false);
				t.rows.set("host", [...rows, [B, T2, "%4", 200, "waiting", 1_004]]);
				// it is still waited for, so the look is repeated (the budget gives the next one 10 s later)
				t.advance(10_000);
				await t.fireDue();
				expect(t.observed.some((o) => o.claudeSession === B)).toBe(true);
			});

			it("gives up after two more looks when the session never shows up", async () => {
				const t = await started();
				t.listeners.get("host")?.({
					event: "UserPromptSubmit",
					at: 1_004,
					session: B,
					pane: "%4",
					tmux: NEO,
				});
				await settled();
				for (let i = 0; i < 6; i++) {
					t.advance(4_000);
					await t.fireDue();
				}
				expect(t.looks).toHaveLength(3);
			});
		});

		it("an event of another tmux server, or of a terminal that is not neo's, asks for no look", async () => {
			const t = await started();
			for (const tmux of ["/tmp/tmux-1000/default,5555,0", undefined])
				t.listeners.get("host")?.({
					event: "UserPromptSubmit",
					at: 3,
					session: B,
					pane: "%4",
					...(tmux ? { tmux } : {}),
				});
			await settled();
			expect(t.looks).toEqual([]);
		});

		it("a burst of events is one look", async () => {
			const t = await started();
			t.hooks.set(A, hook({ status: "busy", lastEvent: "UserPromptSubmit" }));
			const fire = (at: number) =>
				t.listeners.get("host")?.({
					event: "UserPromptSubmit",
					at,
					session: A,
					pane: "%3",
					tmux: NEO,
				});
			fire(1);
			fire(2);
			fire(3);
			await settled();
			expect(t.looks).toHaveLength(1);
		});

		it("an event of a pane the last look did not map (a session just started) asks for one look and observes nothing for it", async () => {
			const t = await started();
			t.hooks.set(B, hook({ session: B, status: "busy" }));
			t.listeners.get("host")?.({
				event: "UserPromptSubmit",
				at: 3,
				session: B,
				pane: "%9",
				tmux: NEO,
			});
			await settled();
			expect(t.looks).toEqual(["host"]);
			expect(t.observed.filter((o) => o.claudeSession === B)).toEqual([]);
		});

		it("the same pane id on another tmux server is not this session", async () => {
			const t = await started();
			t.hooks.set(B, hook({ session: B, status: "busy" }));
			for (const tmux of [
				"/tmp/tmux-1000/default,5555,0",
				"/tmp/tmux-1000/neo,9999,0",
				undefined,
			])
				t.listeners.get("host")?.({
					event: "UserPromptSubmit",
					at: 3,
					session: B,
					pane: "%3",
					...(tmux ? { tmux } : {}),
				});
			await settled();
			expect(t.looks).toEqual([]);
			expect(t.observed).toEqual([]);
		});

		it("an event that is older than the Claude process or the registry is a backlog and no news", async () => {
			const t = setup();
			t.rows.set("host", [[A, T1, "%3", 100, "idle"]]);
			t.state.sessions = [t.session(T1)];
			await t.loop.tick();
			t.looks.length = 0;
			t.freshLooks.length = 0;
			t.advance(5_000);
			t.hooks.set(
				A,
				hook({ status: "idle", failed: "rate_limit", updatedAt: 1_000 }),
			);
			// a StopFailure from yesterday, drained from the spool when the link opened
			t.listeners.get("host")?.({
				event: "StopFailure",
				at: 1 - 86_400,
				session: A,
				pane: "%3",
				tmux: NEO,
			});
			await settled();
			expect(t.looks).toEqual([]);
			expect(t.observed.filter((o) => o.failed)).toEqual([]);
		});

		it("the end of a conversation tells the notifier now, keeps the pane mapped and looks again", async () => {
			const t = await started();
			t.hooks.set(A, hook({ status: "ended", lastEvent: "SessionEnd" }));
			t.listeners.get("host")?.({
				event: "SessionEnd",
				at: 4,
				session: A,
				pane: "%3",
				tmux: NEO,
			});
			expect(t.gone).toEqual([`host/${T1}`]);
			await settled();
			// the pane stays mapped: the events of the next conversation (a /clear starts it) find their way here
			t.advance(5_000);
			t.rows.set("host", [[B, T1, "%3", 100, "busy"]]);
			t.hooks.set(B, hook({ session: B, status: "busy" }));
			t.listeners.get("host")?.({
				event: "UserPromptSubmit",
				at: 5,
				session: B,
				pane: "%3",
				tmux: NEO,
			});
			await settled();
			expect(t.observed.map((o) => o.claudeSession)).toEqual([B]);
		});

		it("a /clear in the pane keeps the pane and starts a new Claude session", async () => {
			const t = await started();
			t.rows.set("host", [[B, T1, "%3", 100, "busy"]]);
			t.hooks.set(
				B,
				hook({ session: B, status: "busy", lastEvent: "UserPromptSubmit" }),
			);
			t.listeners.get("host")?.({
				event: "UserPromptSubmit",
				at: 5,
				session: B,
				pane: "%3",
				tmux: NEO,
			});
			await settled();
			expect(t.observed.map((o) => o.claudeSession)).toEqual([B]);
		});

		it("a registry that has not caught up is asked again a little later, a few times at most", async () => {
			const t = await started();
			// the plugin says busy, the registry still says idle
			t.hooks.set(A, hook({ status: "busy", lastEvent: "UserPromptSubmit" }));
			t.listeners.get("host")?.({
				event: "UserPromptSubmit",
				at: 2,
				session: A,
				pane: "%3",
				tmux: NEO,
			});
			await settled();
			expect(t.looks).toHaveLength(1);
			for (let i = 0; i < 5; i++) {
				t.advance(3_000);
				await t.fireTimers();
			}
			// one look for the event and three settle looks, not an endless loop
			expect(t.freshLooks.filter(Boolean).length).toBeLessThanOrEqual(4);
		});
	});

	describe("confirmWaiting", () => {
		const waiting = async () => {
			const t = setup();
			t.rows.set("host", [[A, T1, "%3", 100, "waiting"]]);
			t.state.sessions = [t.session(T1)];
			await t.loop.tick();
			t.looks.length = 0;
			t.freshLooks.length = 0;
			t.advance(25_000);
			return t;
		};
		const ask = (t: Awaited<ReturnType<typeof waiting>>) =>
			t.loop.confirmWaiting({
				target: "host",
				terminalId: T1,
				claudeSession: A,
			});

		it("is true while a fresh look still finds the session waiting", async () => {
			const t = await waiting();
			expect(await ask(t)).toBe(true);
			expect(t.freshLooks).toEqual([true]);
		});

		it("is false when the prompt was answered at the terminal (the registry says busy again)", async () => {
			const t = await waiting();
			t.rows.set("host", [[A, T1, "%3", 100, "busy"]]);
			expect(await ask(t)).toBe(false);
		});

		// the hook state of the same moment (the registry's update is at most 2 s newer) used to outrank the registry
		const hookWaiting = (t: Awaited<ReturnType<typeof waiting>>) =>
			t.hooks.set(A, {
				session: A,
				status: "waiting",
				waitingFor: "permission prompt",
				pausedForBackground: false,
				agents: [],
				lastEvent: "PermissionRequest",
				updatedAt: 1_000,
			});

		it("is false when the owner answered within 2 s and the command still runs (the registry says busy, 1.5 s after the hook's waiting)", async () => {
			const t = setup();
			t.rows.set("host", [[A, T1, "%3", 100, "waiting", 1_000]]);
			t.state.sessions = [t.session(T1)];
			await t.loop.tick();
			hookWaiting(t);
			t.advance(25_000);
			t.rows.set("host", [[A, T1, "%3", 100, "busy", 1_001.5]]);
			expect(await ask(t)).toBe(false);
		});

		it("is false when another hook allowed the request at once and the registry never said waiting", async () => {
			const t = setup();
			t.rows.set("host", [[A, T1, "%3", 100, "busy", 1_000]]);
			t.state.sessions = [t.session(T1)];
			hookWaiting(t);
			await t.loop.tick();
			t.advance(25_000);
			expect(await ask(t)).toBe(false);
		});

		it("is true when the registry says waiting, whatever an older hook state says", async () => {
			const t = await waiting();
			t.hooks.set(A, {
				session: A,
				status: "busy",
				pausedForBackground: false,
				agents: [],
				lastEvent: "PostToolUse",
				updatedAt: 1_024,
			});
			expect(await ask(t)).toBe(true);
		});

		it("keeps the last word when the machine cannot be reached", async () => {
			const t = await waiting();
			t.failing.add("host");
			expect(await ask(t)).toBe(true);
		});

		it("is false when the session is gone from the pane", async () => {
			const t = await waiting();
			t.rows.set("host", []);
			expect(await ask(t)).toBe(false);
		});
	});

	it("a round never forgets a terminal that is newer than the round: the list is read inside the look", async () => {
		const t = setup({ machines: ["dev-box"] });
		t.rows.set("host", [[A, T1, "%1", 100, "idle"]]);
		t.rows.set("dev-box", [[C, T3, "%1", 100, "idle"]]);
		t.state.sessions = [t.session(T3, "dev-box"), t.session(T1)];
		await t.loop.tick();
		t.advance(31_000);
		// the next round meets a slow machine first
		let release = () => {};
		t.gates.set("dev-box", new Promise<void>((resolve) => (release = resolve)));
		const round = t.loop.tick();
		await settled();
		// meanwhile a terminal opens on the host, with a prompt, and a look of the host maps it
		t.rows.set("host", [
			[A, T1, "%1", 100, "idle"],
			[B, T2, "%2", 200, "waiting"],
		]);
		t.state.sessions = [t.session(T3, "dev-box"), t.session(T1), t.session(T2)];
		t.listeners.get("host")?.({
			event: "PermissionRequest",
			at: 1_004,
			session: B,
			pane: "%2",
			tmux: "/tmp/tmux-1000/neo,4242,0",
		});
		await settled();
		release();
		await round;
		expect(t.gone).not.toContain(`host/${T2}`);
		expect(
			await t.loop.confirmWaiting({
				target: "host",
				terminalId: T2,
				claudeSession: B,
			}),
		).toBe(true);
	});

	it("holds a hub link per machine while push is on and releases it after", async () => {
		const t = setup();
		t.rows.set("host", [[A, T1, "%1", 100, "idle"]]);
		t.state.sessions = [t.session(T1)];
		await t.loop.tick();
		t.advance(31_000);
		await t.loop.tick();
		expect(t.acquired).toEqual(["host"]);
		expect(t.released).toEqual([]);
		t.state.enabled = false;
		await t.loop.tick();
		expect(t.released).toEqual(["host"]);
		expect(t.listeners.size).toBe(0);
	});

	it("lets the link go when the last session of a machine ends", async () => {
		const t = setup();
		t.rows.set("host", [[A, T1, "%1", 100, "idle"]]);
		t.state.sessions = [t.session(T1)];
		await t.loop.tick();
		t.state.sessions = [t.session(T1, "host", false)];
		t.advance(31_000);
		await t.loop.tick();
		expect(t.released).toEqual(["host"]);
		expect(t.gone).toEqual([`host/${T1}`]);
	});

	it("reads the tail once to tell a failed turn without the plugin", async () => {
		const t = setup();
		t.rows.set("host", [[A, T1, "%1", 100, "busy"]]);
		t.state.sessions = [t.session(T1)];
		await t.loop.tick();
		expect(t.reads).toEqual([]);
		t.rows.set("host", [[A, T1, "%1", 100, "idle"]]);
		t.state.tail = Buffer.from(
			[
				"cut off first line",
				JSON.stringify({ type: "user", message: { content: "hi" } }),
				JSON.stringify({
					type: "assistant",
					isApiErrorMessage: true,
					error: "rate_limit",
					message: { content: [{ type: "text", text: "secret words" }] },
				}),
			].join("\n"),
		);
		t.advance(31_000);
		await t.loop.tick();
		expect(t.reads).toHaveLength(1);
		expect(t.reads[0]).toMatchObject({
			path: expect.stringMatching(/^\.claude\/projects\//),
			fromEnd: true,
			maxBytes: 65_536,
		});
		expect(t.observed.at(-1)).toMatchObject({
			state: "idle",
			failed: "rate_limit",
		});
		// once only: the next look finds idle after idle
		t.advance(31_000);
		await t.loop.tick();
		expect(t.reads).toHaveLength(1);
	});

	it("does not read the tail when the plugin's state is fresh", async () => {
		const t = setup();
		t.rows.set("host", [[A, T1, "%1", 100, "busy"]]);
		t.state.sessions = [t.session(T1)];
		await t.loop.tick();
		t.hooks.set(A, {
			session: A,
			status: "idle",
			pausedForBackground: false,
			agents: [],
			lastEvent: "Stop",
			updatedAt: 1_000_000 / 1000,
		});
		t.rows.set("host", [[A, T1, "%1", 100, "idle"]]);
		t.advance(31_000);
		await t.loop.tick();
		expect(t.reads).toEqual([]);
	});

	it("an unreachable machine is skipped for five minutes", async () => {
		const t = setup();
		t.failing.add("host");
		t.rows.set("host", [[A, T1, "%1", 100, "busy"]]);
		t.state.sessions = [t.session(T1)];
		await t.loop.tick();
		expect(t.observed).toEqual([]);
		t.advance(200_000);
		await t.loop.tick();
		expect(t.looks).toHaveLength(1);
		t.advance(101_000);
		await t.loop.tick();
		expect(t.looks).toHaveLength(2);
	});

	it("a terminal that was closed while its prompt is open is forgotten at the next look, also while another terminal of the machine runs", async () => {
		const t = setup();
		t.rows.set("host", [
			[A, T1, "%1", 100, "waiting"],
			[B, T2, "%2", 200, "busy"],
		]);
		t.state.sessions = [t.session(T1), t.session(T2)];
		await t.loop.tick();
		expect(t.gone).toEqual([]);
		t.state.sessions = [t.session(T1, "host", false), t.session(T2)];
		t.advance(31_000);
		await t.loop.tick();
		expect(t.gone).toEqual([`host/${T1}`]);
		// and the confirming look of a push that was already due says no
		expect(
			await t.loop.confirmWaiting({
				target: "host",
				terminalId: T1,
				claudeSession: A,
			}),
		).toBe(false);
	});

	it("Claude leaving a pane forgets it", async () => {
		const t = setup();
		t.rows.set("host", [[A, T1, "%1", 100, "busy"]]);
		t.state.sessions = [t.session(T1)];
		await t.loop.tick();
		t.rows.set("host", []);
		t.advance(31_000);
		await t.loop.tick();
		expect(t.gone).toEqual([`host/${T1}`]);
	});

	it("start schedules a round, stop cancels it and releases everything", async () => {
		const t = setup();
		t.rows.set("host", [[A, T1, "%1", 100, "idle"]]);
		t.state.sessions = [t.session(T1)];
		await t.loop.tick();
		t.loop.start();
		t.loop.stop();
		expect(t.released).toEqual(["host"]);
	});
});

describe("apiErrorOfTail", () => {
	const line = (o: object) => JSON.stringify(o);
	it("finds an API error in the last assistant record only", () => {
		const error = line({
			type: "assistant",
			isApiErrorMessage: true,
			error: "rate_limit",
		});
		const ok = line({ type: "assistant", message: {} });
		expect(apiErrorOfTail(Buffer.from(`x\n${error}\n`))).toBe("rate_limit");
		expect(apiErrorOfTail(Buffer.from(`x\n${error}\n${ok}\n`))).toBeNull();
		expect(
			apiErrorOfTail(
				Buffer.from(`x\n${ok}\n${error}\n${line({ type: "system" })}\n`),
			),
		).toBe("rate_limit");
	});

	it("ignores a cut first line unless the file was read whole", () => {
		const error = line({
			type: "assistant",
			isApiErrorMessage: true,
			error: "server_error",
		});
		expect(apiErrorOfTail(Buffer.from(error))).toBeNull();
		expect(apiErrorOfTail(Buffer.from(error), true)).toBe("server_error");
	});

	it("keeps only a short code and falls back to error", () => {
		expect(
			apiErrorOfTail(
				Buffer.from(
					`x\n${line({ type: "assistant", isApiErrorMessage: true, error: "Bad Thing!" })}`,
				),
			),
		).toBe("error");
		expect(
			apiErrorOfTail(
				Buffer.from(
					`x\n${line({ type: "assistant", isApiErrorMessage: true })}`,
				),
			),
		).toBe("error");
		expect(apiErrorOfTail(Buffer.from(""))).toBeNull();
		expect(apiErrorOfTail(Buffer.from("x\nnot json\n"))).toBeNull();
	});
});
