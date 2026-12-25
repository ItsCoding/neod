import { describe, expect, it } from "vitest";
import {
	ClaudeNotifier,
	durationText,
	type Observation,
	pushText,
} from "./notifier.js";

/** A clock and timers that move together, in milliseconds. */
function fakeTime() {
	let now = 1_000_000;
	let id = 0;
	const pending = new Map<number, { at: number; run: () => void }>();
	return {
		now: () => now,
		timers: {
			setTimeout: (run: () => void, ms: number) => {
				const handle = ++id;
				pending.set(handle, { at: now + ms, run });
				return handle;
			},
			clearTimeout: (handle: unknown) => {
				pending.delete(handle as number);
			},
		},
		/** Moves the clock forward and runs every timer that falls due, in order. */
		run(ms: number) {
			const end = now + ms;
			for (;;) {
				const due = [...pending.entries()]
					.filter(([, t]) => t.at <= end)
					.sort((a, b) => a[1].at - b[1].at)[0];
				if (!due) break;
				pending.delete(due[0]);
				now = Math.max(now, due[1].at);
				due[1].run();
			}
			now = end;
		},
		set: (to: number) => {
			now = to;
		},
		pending: () => pending.size,
	};
}

function setup(
	over: {
		eventOn?: (kind: string) => boolean;
		devices?: number;
		watched?: boolean;
		approval?: boolean;
		send?: () => Promise<unknown>;
		limits?: object;
		confirm?: (o: Observation) => Promise<boolean>;
	} = {},
) {
	const time = fakeTime();
	const sent: unknown[][] = [];
	const state = {
		watched: over.watched ?? false,
		approval: over.approval ?? false,
		devices: over.devices ?? 1,
		off: new Set<string>(),
	};
	const notifier = new ClaudeNotifier({
		notify: {
			send: ((...args: unknown[]) => {
				sent.push(args);
				return over.send ? over.send() : Promise.resolve({});
			}) as never,
			eventOn: (kind) => !state.off.has(kind),
			deviceCount: () => state.devices,
		},
		watched: () => state.watched,
		approvalPending: () => state.approval,
		...(over.confirm ? { confirmWaiting: over.confirm } : {}),
		clock: time.now,
		timers: time.timers,
		...(over.limits ? { limits: over.limits } : {}),
	});
	const T = 1_000_000;
	const obs = (
		state: Observation["state"],
		at: number,
		extra: Partial<Observation> = {},
	): Observation => ({
		target: "host",
		terminalId: "abcdefghij",
		name: "build fix",
		claudeSession: "s1",
		state,
		at: T + at,
		...extra,
	});
	return { notifier, time, sent, state, obs };
}

describe("ClaudeNotifier", () => {
	it("pushes waiting once the prompt has stood for 20 s", () => {
		const { notifier: n, time, sent, obs } = setup();
		n.observe(obs("busy", 0));
		n.observe(obs("waiting", 1_000, { waitingFor: "permission prompt" }));
		time.run(20_000);
		expect(sent).toEqual([
			[
				{
					key: "claude.waiting:abcdefghij",
					kind: "claude.waiting",
					title: "Claude Code waits for you",
					body: "build fix on the host shows a permission prompt.",
					href: "/terminal/abcdefghij?view=chat",
				},
				{ only: "push" },
			],
		]);
	});

	it("no waiting push when the prompt is answered within the grace time", () => {
		const { notifier: n, time, sent, obs } = setup();
		n.observe(obs("busy", 0));
		n.observe(obs("waiting", 1_000));
		time.run(14_000);
		n.observe(obs("busy", 15_000));
		time.run(30_000);
		expect(sent).toEqual([]);
	});

	it("asks for a fresh look when the grace time is over and pushes only if the prompt still stands", async () => {
		let answer = true;
		const asked: Observation[] = [];
		const {
			notifier: n,
			time,
			sent,
			obs,
		} = setup({
			confirm: async (o) => {
				asked.push(o);
				return answer;
			},
		});
		n.observe(obs("busy", 0));
		n.observe(obs("waiting", 1_000, { waitingFor: "permission prompt" }));
		time.run(19_000);
		expect(asked).toEqual([]);
		time.run(1_000);
		expect(asked).toHaveLength(1);
		await Promise.resolve();
		await Promise.resolve();
		expect(sent).toHaveLength(1);

		// the same prompt, but answered at the terminal while the command runs: the look says no
		answer = false;
		time.set(2_000_000);
		n.observe(obs("busy", 1_000_000));
		n.observe(obs("waiting", 1_001_000));
		time.run(20_000);
		await Promise.resolve();
		await Promise.resolve();
		expect(asked).toHaveLength(2);
		expect(sent).toHaveLength(1);
	});

	it("no waiting push when the look that confirms it finds the session busy again", async () => {
		const state: { n?: ClaudeNotifier } = {};
		const {
			notifier: n,
			time,
			sent,
			obs,
		} = setup({
			confirm: async (o) => {
				// the look observes what it found before it answers
				state.n?.observe({ ...o, state: "busy", at: o.at + 5_000 });
				return true;
			},
		});
		state.n = n;
		n.observe(obs("busy", 0));
		n.observe(obs("waiting", 1_000));
		time.run(20_000);
		await Promise.resolve();
		await Promise.resolve();
		expect(sent).toEqual([]);
	});

	it("a confirmation that fails lets the push go out (the last word stands)", async () => {
		const {
			notifier: n,
			time,
			sent,
			obs,
		} = setup({
			confirm: async () => {
				throw new Error("unreachable");
			},
		});
		n.observe(obs("busy", 0));
		n.observe(obs("waiting", 1_000));
		time.run(20_000);
		await new Promise((resolve) => setImmediate(resolve));
		expect(sent).toHaveLength(1);
	});

	it("no finished push for a turn the owner stopped with Esc", () => {
		const { notifier: n, sent, obs } = setup();
		n.observe(obs("idle", 0));
		n.observe(obs("busy", 1_000));
		n.observe(obs("idle", 91_000, { interrupted: true }));
		expect(sent).toEqual([]);
	});

	it("a prompt found on start is not announced, but one that a session that just began shows is", () => {
		const found = setup();
		found.notifier.observe(found.obs("waiting", 0));
		found.time.run(60_000);
		expect(found.sent).toEqual([]);
		const fresh = setup();
		fresh.notifier.observe(fresh.obs("waiting", 0, { live: true }));
		fresh.time.run(20_000);
		expect(fresh.sent).toHaveLength(1);
		// and it is the same prompt afterwards: no second timer
		fresh.notifier.observe(fresh.obs("waiting", 21_000, { live: true }));
		fresh.time.run(60_000);
		expect(fresh.sent).toHaveLength(1);
	});

	it("a prompt that is observed again keeps its one timer", () => {
		const { notifier: n, time, sent, obs } = setup();
		n.observe(obs("busy", 0));
		n.observe(obs("waiting", 1_000));
		time.run(10_000);
		n.observe(obs("waiting", 11_000));
		time.run(10_500);
		expect(sent).toHaveLength(1);
		time.run(60_000);
		expect(sent).toHaveLength(1);
	});

	it("pushes finished for a turn of a minute or more, not for a short one", () => {
		const { notifier: n, time, sent, obs } = setup();
		n.observe(obs("idle", 0));
		n.observe(obs("busy", 1_000));
		n.observe(obs("idle", 91_000));
		expect(sent).toHaveLength(1);
		expect((sent[0]?.[0] as { body: string } | undefined)?.body).toBe(
			"build fix on the host is done after 1 min.",
		);
		time.set(2_000_000);
		n.observe(obs("busy", 1_000_000));
		n.observe(obs("idle", 1_030_000));
		expect(sent).toHaveLength(1);
	});

	it("pushes failed with the reason, whatever the turn's length", () => {
		const { notifier: n, sent, obs } = setup();
		n.observe(obs("idle", 0));
		n.observe(obs("busy", 1_000));
		n.observe(obs("idle", 6_000, { failed: "rate_limit" }));
		expect(sent).toHaveLength(1);
		expect((sent[0]?.[0] as { kind: string } | undefined)?.kind).toBe(
			"claude.failed",
		);
		expect((sent[0]?.[0] as { body: string } | undefined)?.body).toBe(
			"build fix on the host: rate limit.",
		);
	});

	it("says nothing for background work and for what it finds on start", () => {
		const { notifier: n, time, sent, obs } = setup();
		n.observe(obs("waiting", 0));
		time.run(60_000);
		expect(sent).toEqual([]);
		const other = setup();
		other.notifier.observe(obs("idle", 0));
		other.notifier.observe(obs("busy", 1_000));
		other.notifier.observe(obs("idle", 200_000, { pausedForBackground: true }));
		expect(other.sent).toEqual([]);
		const first = setup();
		first.notifier.observe(obs("idle", 0));
		first.time.run(60_000);
		expect(first.sent).toEqual([]);
	});

	it("no push while somebody watches the chat", () => {
		const { notifier: n, time, sent, obs } = setup({ watched: true });
		n.observe(obs("idle", 0));
		n.observe(obs("busy", 1_000));
		n.observe(obs("waiting", 2_000));
		time.run(25_000);
		n.observe(obs("idle", 100_000));
		n.observe(obs("busy", 101_000));
		n.observe(obs("idle", 102_000, { failed: "server_error" }));
		expect(sent).toEqual([]);
	});

	it("leaves an approval to the approvals' own push", () => {
		const { notifier: n, time, sent, obs } = setup({ approval: true });
		n.observe(obs("busy", 0));
		n.observe(obs("waiting", 1_000, { waitingFor: "permission prompt" }));
		time.run(25_000);
		expect(sent).toEqual([]);
		n.observe(obs("busy", 30_000));
		n.observe(obs("idle", 120_000));
		expect(sent).toHaveLength(1);
	});

	it("never pushes the same kind of one session twice within the cooldown", () => {
		const { notifier: n, time, sent, obs } = setup();
		n.observe(obs("idle", 0));
		n.observe(obs("busy", 1_000));
		n.observe(obs("idle", 91_000));
		expect(sent).toHaveLength(1);
		time.run(5 * 60_000);
		n.observe(obs("busy", 400_000));
		n.observe(obs("idle", 500_000));
		expect(sent).toHaveLength(1);
		time.run(6 * 60_000);
		n.observe(obs("busy", 900_000));
		n.observe(obs("idle", 1_000_000));
		expect(sent).toHaveLength(2);
	});

	it("stops at 10 Claude pushes an hour over all machines", () => {
		const { notifier: n, sent, obs } = setup();
		for (let i = 0; i < 12; i++) {
			const at = { terminalId: `session${i}x`, target: `machine${i % 3}` };
			n.observe(obs("idle", 0, at));
			n.observe(obs("busy", 1_000, at));
			n.observe(obs("idle", 91_000, at));
		}
		expect(sent).toHaveLength(10);
	});

	it("one VM can use only 5 of the 10 pushes an hour, so a hostile VM leaves room for the host", () => {
		const { notifier: n, sent, obs } = setup();
		for (let i = 0; i < 12; i++) {
			const at = { terminalId: `session${i}x`, target: "vm" };
			n.observe(obs("idle", 0, at));
			n.observe(obs("busy", 1_000, at));
			n.observe(obs("idle", 91_000, at));
		}
		expect(sent).toHaveLength(5);
		const host = { terminalId: "hostsess1x", target: "host" };
		n.observe(obs("idle", 0, host));
		n.observe(obs("busy", 1_000, host));
		n.observe(obs("idle", 91_000, host));
		expect(sent).toHaveLength(6);
	});

	it("the host has no share of its own: with only the host in use all 10 pushes of the hour can go", () => {
		const { notifier: n, sent, obs } = setup();
		for (let i = 0; i < 12; i++) {
			const at = { terminalId: `session${i}x`, target: "host" };
			n.observe(obs("idle", 0, at));
			n.observe(obs("busy", 1_000, at));
			n.observe(obs("idle", 91_000, at));
		}
		expect(sent).toHaveLength(10);
	});

	it("the hour moves on: an old push no longer counts", () => {
		const { notifier: n, time, sent, obs } = setup({ limits: { perHour: 1 } });
		n.observe(obs("idle", 0));
		n.observe(obs("busy", 1_000));
		n.observe(obs("idle", 91_000));
		time.run(61 * 60_000);
		const again = { terminalId: "otherses1x" };
		n.observe(obs("idle", 0, again));
		n.observe(obs("busy", 1_000, again));
		n.observe(obs("idle", 91_000, again));
		expect(sent).toHaveLength(2);
	});

	it("respects the switch and needs a device", () => {
		const off = setup();
		off.state.off.add("claude.finished");
		off.notifier.observe(off.obs("idle", 0));
		off.notifier.observe(off.obs("busy", 1_000));
		off.notifier.observe(off.obs("idle", 91_000));
		expect(off.sent).toEqual([]);
		const none = setup({ devices: 0 });
		none.notifier.observe(none.obs("idle", 0));
		none.notifier.observe(none.obs("busy", 1_000));
		none.notifier.observe(none.obs("idle", 91_000));
		expect(none.sent).toEqual([]);
	});

	it("a /clear starts the session's record again", () => {
		const { notifier: n, sent, obs } = setup();
		n.observe(obs("busy", 0));
		n.observe(obs("idle", 90_000, { claudeSession: "s2" }));
		expect(sent).toEqual([]);
	});

	it("forgets a session that is gone and its timer", () => {
		const { notifier: n, time, sent, obs } = setup();
		n.observe(obs("busy", 0));
		n.observe(obs("waiting", 1_000));
		expect(time.pending()).toBe(1);
		n.gone("host", "abcdefghij");
		expect(time.pending()).toBe(0);
		time.run(30_000);
		expect(sent).toEqual([]);
		n.observe(obs("idle", 40_000));
		n.stop();
		expect(time.pending()).toBe(0);
	});

	it("survives a send that rejects or throws", async () => {
		let calls = 0;
		const {
			notifier: n,
			time,
			sent,
			obs,
		} = setup({
			send: () => {
				calls++;
				if (calls === 1) return Promise.reject(new Error("push service down"));
				if (calls === 2) throw new Error("sync");
				return Promise.resolve({});
			},
		});
		for (const [i, id] of [
			"aaaaaaaaaa",
			"bbbbbbbbbb",
			"cccccccccc",
		].entries()) {
			n.observe(obs("idle", 0, { terminalId: id }));
			n.observe(obs("busy", 1_000, { terminalId: id }));
			expect(() =>
				n.observe(obs("idle", 91_000, { terminalId: id })),
			).not.toThrow();
			time.run(i);
		}
		await Promise.resolve();
		expect(sent).toHaveLength(3);
	});
});

describe("pushes of saved servers", () => {
	const server = (id: string) => ({ target: id, name: "work" });

	it("names the server and opens the session's terminal, not a chat view", () => {
		const time = fakeTime();
		const sent: Array<{ body: string; href: string }> = [];
		const notifier = new ClaudeNotifier({
			notify: {
				send: (async (message: (typeof sent)[number]) => {
					sent.push(message);
				}) as never,
				eventOn: () => true,
				deviceCount: () => 1,
			},
			watched: () => false,
			serverName: (target) =>
				target.startsWith("srv-") ? "web-02" : undefined,
			clock: time.now,
			timers: time.timers,
		});
		const o: Observation = {
			...server("srv-0000000a"),
			terminalId: "abcdefghij",
			claudeSession: "s1",
			state: "busy",
			at: 0,
		};
		notifier.observe(o);
		notifier.observe({ ...o, state: "waiting", at: 1 });
		time.run(20_000);
		expect(sent).toMatchObject([
			{
				body: "work on web-02 shows a dialog.",
				href: "/terminal/abcdefghij",
			},
		]);
	});

	it("a dialog there is the push by either switch: needs you, else waits for you", () => {
		const said = (on: string[]) => {
			const time = fakeTime();
			const sent: Array<{ key: string; kind: string; title: string }> = [];
			const notifier = new ClaudeNotifier({
				notify: {
					send: (async (message: (typeof sent)[number]) => {
						sent.push(message);
					}) as never,
					eventOn: (event) => on.includes(event),
					deviceCount: () => 1,
				},
				watched: () => false,
				clock: time.now,
				timers: time.timers,
			});
			const o: Observation = {
				...server("srv-0000000a"),
				terminalId: "abcdefghij",
				claudeSession: "s1",
				state: "busy",
				at: 0,
			};
			notifier.observe(o);
			notifier.observe({ ...o, state: "waiting", at: 1 });
			time.run(20_000);
			return sent;
		};
		expect(said(["claude.approval"])).toMatchObject([
			{
				key: "claude.waiting:abcdefghij",
				kind: "claude.approval",
				title: "Claude Code needs you",
			},
		]);
		expect(said(["claude.waiting"])).toMatchObject([
			{ kind: "claude.waiting", title: "Claude Code waits for you" },
		]);
		expect(said(["claude.finished"])).toEqual([]);
	});

	it("gives every server its own share of the hour, so one cannot use up the others'", () => {
		const { notifier: n, sent, obs } = setup();
		const turns = (target: string, count: number) => {
			for (let i = 0; i < count; i++) {
				const terminalId = `${target.slice(-1)}00000000${i}`;
				n.observe(obs("busy", 0, { target, terminalId }));
				n.observe(obs("idle", 120_000, { target, terminalId }));
			}
		};
		turns("srv-0000000a", 9);
		expect(sent).toHaveLength(5);
		turns("srv-0000000b", 3);
		expect(sent).toHaveLength(8);
	});
});

describe("pushText and durationText", () => {
	const o: Observation = {
		target: "box",
		terminalId: "abcdefghij",
		name: null,
		claudeSession: "s",
		state: "idle",
		at: 0,
	};
	it("names the session and the machine", () => {
		expect(pushText("waiting", o)).toEqual({
			title: "Claude Code waits for you",
			body: "A session on box shows a dialog.",
		});
		expect(pushText("waiting", { ...o, waitingFor: "input needed" }).body).toBe(
			"A session on box shows a question.",
		);
		expect(pushText("finished", { ...o, target: "host" }, 45_000)).toEqual({
			title: "Claude Code finished",
			body: "A session on the host is done after 45 s.",
		});
		expect(pushText("failed", { ...o, failed: "billing_error" })).toEqual({
			title: "Claude Code stopped",
			body: "A session on box: billing problem.",
		});
		expect(pushText("failed", { ...o, name: "x".repeat(80) }).body).toBe(
			`${"x".repeat(60)} on box: error.`,
		);
	});

	it("rounds a duration down", () => {
		expect(durationText(45_000)).toBe("45 s");
		expect(durationText(90_000)).toBe("1 min");
		expect(durationText(12 * 60_000 + 59_000)).toBe("12 min");
		expect(durationText(65 * 60_000)).toBe("1 h 5 min");
		expect(durationText(120 * 60_000)).toBe("2 h");
	});
});
