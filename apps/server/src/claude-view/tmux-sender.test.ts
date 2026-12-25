import type { RunScriptOptions } from "@neo/host";
import { beforeEach, describe, expect, it } from "vitest";
import { BridgeInbox, type InboxKey, type SendView } from "./bridge/inbox.js";
import type { DeliveryUpdate } from "./delivery.js";
import type { LiveSession } from "./locate.js";
import type { HookLiveState } from "./plugin/spool.js";
import type { RunScript } from "./probe.js";
import type { Timers } from "./service.js";
import {
	CAPTURE_SCRIPT,
	ENTER_SCRIPT,
	KEY_SCRIPT,
	LOOK_SCRIPT,
	PASTE_SCRIPT,
	type PaneRef,
} from "./tmux-scripts.js";
import {
	TMUX_RETRY_MS,
	TmuxSender,
	type TmuxSenderDeps,
} from "./tmux-sender.js";

const ID = "abcdefghij";
const PID = 4321;
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RULE = "─".repeat(60);
const NOW_MS = 1_800_000_000_000;
const KEY: InboxKey = { target: "host", claudeSession: A };

const screens = {
	idle: ["● Done.", "", RULE, "❯ ", RULE, "  ? for shortcuts"].join("\n"),
	shows: (text: string) =>
		["● Done.", "", RULE, `❯ ${text}`, RULE, "  ? for shortcuts"].join("\n"),
	busy: ["✻ Working… (esc to interrupt)", "", RULE, "❯ ", RULE].join("\n"),
	draft: ["● Done.", "", RULE, "❯ half a thought", RULE].join("\n"),
	dialog: [
		"● Bash(rm -rf build)",
		"",
		"Do you want to proceed?",
		"❯ 1. Yes",
		"  2. No",
		"",
		"Esc to cancel",
	].join("\n"),
};

const look = (
	over: {
		screen?: string;
		sessionId?: string;
		status?: "idle" | "busy" | "waiting";
		waitingFor?: string;
		updatedAt?: number;
	} = {},
) =>
	[
		"mode 0 4242",
		"alive 1",
		`reg ${JSON.stringify({
			pid: PID,
			sessionId: over.sessionId ?? A,
			cwd: "/work/demo",
			startedAt: 1,
			status: over.status ?? "idle",
			...(over.waitingFor ? { waitingFor: over.waitingFor } : {}),
			updatedAt: over.updatedAt ?? NOW_MS / 1000 - 5,
		})}`,
		"screen",
		over.screen ?? screens.idle,
	].join("\n");

type Step = [
	script: string,
	answer?: { code?: number; stdout?: string } | Error,
];
let queue: Step[];
let calls: (RunScriptOptions & { name: string })[];
const NAMES = new Map([
	[LOOK_SCRIPT, "LOOK"],
	[PASTE_SCRIPT, "PASTE"],
	[ENTER_SCRIPT, "ENTER"],
	[KEY_SCRIPT, "KEY"],
	[CAPTURE_SCRIPT, "CAPTURE"],
]);
const run: RunScript = async (options) => {
	const name = NAMES.get(options.script) ?? "OTHER";
	calls.push({ ...options, name });
	const next = queue.shift();
	if (!next) throw new Error(`unexpected call ${name}`);
	if (next[0] !== options.script)
		throw new Error(`expected ${NAMES.get(next[0])}, got ${name}`);
	const answer = next[1];
	if (answer instanceof Error) throw answer;
	return { code: 0, stdout: "", stderr: "", ...answer };
};
const expectCalls = (...steps: Step[]) => {
	queue.push(...steps);
};
const lookStep = (over?: Parameters<typeof look>[0]): Step => [
	LOOK_SCRIPT,
	{ stdout: look(over) },
];
/** A whole successful send of `text`: look, paste, look (shows it), Enter. */
const sendSteps = (text: string): Step[] => [
	lookStep(),
	[PASTE_SCRIPT],
	lookStep({ screen: screens.shows(text) }),
	[ENTER_SCRIPT],
];
const names = () => calls.map((c) => c.name);

/** Let the worker's promises run. */
const settle = async () => {
	for (let i = 0; i < 60; i++) await new Promise<void>((r) => setImmediate(r));
};

function manualTimers() {
	let next = 1;
	const pending = new Map<number, () => void>();
	const timers: Timers = {
		setTimeout(fn) {
			const id = next++;
			pending.set(id, fn);
			return id;
		},
		clearTimeout(handle) {
			pending.delete(handle as number);
		},
	};
	return {
		timers,
		count: () => pending.size,
		async fire() {
			const due = [...pending.values()];
			pending.clear();
			for (const fn of due) fn();
			await settle();
		},
	};
}

interface Watch {
	sendId: string;
	text: string;
	update: (u: DeliveryUpdate) => void;
	cancelled: boolean;
}
let inbox: BridgeInbox;
let timers: ReturnType<typeof manualTimers>;
let watches: Watch[];
let activity: ((target: string, terminalId: string) => void)[];
let liveNow: LiveSession | null;
let paneNow: PaneRef | null;
let viewOpen: boolean;
let hook: HookLiveState | undefined;
let settled: SendView[];
let n: number;

const liveSession = (): LiveSession => ({
	pid: PID,
	sessionId: A,
	cwd: "/work/demo",
	startedAt: 1,
	status: "idle",
});

function makeSender(over: Partial<TmuxSenderDeps> = {}): TmuxSender {
	return new TmuxSender({
		inbox,
		service: {
			pane: (_target, terminalId) =>
				viewOpen && terminalId === ID ? paneNow : null,
			live: (_target, terminalId) =>
				viewOpen && terminalId === ID ? liveNow : null,
			watchDelivery: (_target, _id, watch, update) => {
				const entry: Watch = { ...watch, update, cancelled: false };
				watches.push(entry);
				return () => {
					entry.cancelled = true;
				};
			},
			onActivity: (listener) => {
				activity.push(listener);
				return () => {
					activity = activity.filter((l) => l !== listener);
				};
			},
		},
		driver: () => ({ runScript: run }),
		hub: { hookState: () => hook },
		timers: timers.timers,
		now: () => NOW_MS,
		random: (size) => Buffer.alloc(size, 7),
		sleep: async () => {},
		...over,
	});
}

const queuePrompt = (text: string) =>
	inbox.enqueue(KEY, {
		source: "tmux",
		kind: "prompt",
		text,
		clientId: `c${++n}`,
		owner: "login1",
		audit: {},
	});
const queueCommand = (command: string, args = "") =>
	inbox.enqueue(KEY, {
		source: "tmux",
		kind: "command",
		command,
		args,
		clientId: `c${++n}`,
		owner: "login1",
		audit: {},
	});
const queueStop = () =>
	inbox.enqueue(KEY, {
		source: "tmux",
		kind: "stop",
		clientId: `c${++n}`,
		owner: "login1",
		audit: {},
	});
const viewOf = (id: string) => {
	const view = inbox.sends(KEY).find((v) => v.id === id);
	if (!view) throw new Error("no such send");
	return view;
};
const to = { target: "host", terminalId: ID, claudeSession: A };

beforeEach(() => {
	queue = [];
	calls = [];
	watches = [];
	activity = [];
	settled = [];
	n = 0;
	hook = undefined;
	viewOpen = true;
	liveNow = liveSession();
	paneNow = { paneId: "%3", serverPid: 777 };
	timers = manualTimers();
	inbox = new BridgeInbox({
		now: () => NOW_MS,
		onSettled: (_key, view) => void settled.push(view),
	});
});

describe("TmuxSender", () => {
	it("types nothing, peeks nothing and closes nothing while the machine has not named the pane", async () => {
		const sender = makeSender();
		paneNow = null;
		expect(sender.available(to)).toBe(false);
		queuePrompt("hello");
		sender.kick(to);
		await settle();
		expect(calls).toEqual([]);
		await expect(sender.peek(to.target, to.terminalId)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(
			await sender.closeOverlay(to.target, to.terminalId, "1 1"),
		).toMatchObject({
			ok: false,
			reason: "not-live",
		});
		expect(calls).toEqual([]);
		sender.stop();
	});

	it("types the next message with the live session's pid and confirms it from the transcript", async () => {
		const sender = makeSender();
		const sent = queuePrompt("hello");
		expectCalls(...sendSteps("hello"));
		sender.kick(to);
		await settle();
		expect(names()).toEqual(["LOOK", "PASTE", "LOOK", "ENTER"]);
		expect(calls[0]?.args).toEqual([ID, String(PID), "%3", "777"]);
		expect(calls[1]).toMatchObject({
			args: [ID, String(PID), "%3", "777", "neo-cv-hhhhhhhhhhhh", "cr"],
			stdin: "hello",
		});
		// Enter was pressed; the transcript has not confirmed yet
		expect(viewOf(sent.id).state).toBe("offered");
		expect(watches).toHaveLength(1);
		expect(watches[0]).toMatchObject({ sendId: sent.id, text: "hello" });
		watches[0]?.update({ sendId: sent.id, outcome: "delivered" });
		expect(viewOf(sent.id).state).toBe("submitted");
		sender.stop();
	});

	it("a command is typed as /name args and ends ran", async () => {
		const sender = makeSender();
		const sent = queueCommand("review", "main");
		expectCalls(...sendSteps("/review main"));
		sender.kick(to);
		await settle();
		expect(calls[1]?.stdin).toBe("/review main");
		watches[0]?.update({ sendId: sent.id, outcome: "delivered" });
		expect(viewOf(sent.id).state).toBe("ran");
		sender.stop();
	});

	it("a command that opens one of Claude Code's panels ends ran when the registry says dialog open, and its watch is dropped", async () => {
		const sender = makeSender();
		const sent = queueCommand("usage");
		expectCalls(
			...sendSteps("/usage"),
			lookStep({ status: "waiting", waitingFor: "dialog open" }),
		);
		sender.kick(to);
		await settle();
		expect(viewOf(sent.id).state).toBe("ran");
		expect(watches[0]?.cancelled).toBe(true);
		sender.stop();
	});

	it("only a command that is meant to open a panel is ended by a dialog open in the registry", async () => {
		const sender = makeSender();
		const sent = queueCommand("compact");
		expectCalls(
			...sendSteps("/compact"),
			lookStep({ status: "waiting", waitingFor: "dialog open" }),
		);
		sender.kick(to);
		await settle();
		expect(viewOf(sent.id).state).toBe("offered");
		expect(watches[0]?.cancelled).toBe(false);
		sender.stop();
	});

	it("an unreadable screen is held on first sight and pasted into at a later try that sees the same registry status and timestamp", async () => {
		let clock = NOW_MS;
		const sender = makeSender({ now: () => clock });
		const sent = queuePrompt("hello");
		const quiet = { screen: "$ not claude", updatedAt: NOW_MS / 1000 - 600 };
		expectCalls([LOOK_SCRIPT, { stdout: look(quiet) }]);
		sender.kick(to);
		await settle();
		expect(viewOf(sent.id)).toMatchObject({
			state: "held",
			heldFor: "terminal",
		});
		expect(names()).toEqual(["LOOK"]);
		// the retry comes less than 2 s later: still held
		clock += 1000;
		expectCalls([LOOK_SCRIPT, { stdout: look(quiet) }]);
		await timers.fire();
		expect(names()).toEqual(["LOOK", "LOOK"]);
		expect(viewOf(sent.id).state).toBe("held");
		// the registry wrote something in between: a new first sight
		clock += 3000;
		expectCalls([
			LOOK_SCRIPT,
			{ stdout: look({ ...quiet, updatedAt: NOW_MS / 1000 + 3 }) },
		]);
		await timers.fire();
		expect(names()).toEqual(["LOOK", "LOOK", "LOOK"]);
		expect(viewOf(sent.id).state).toBe("held");
		// 3 s on with nothing changed: pasted
		clock += 3000;
		expectCalls(
			[
				LOOK_SCRIPT,
				{ stdout: look({ ...quiet, updatedAt: NOW_MS / 1000 + 3 }) },
			],
			[PASTE_SCRIPT],
			lookStep({ screen: screens.shows("hello") }),
			[ENTER_SCRIPT],
		);
		await timers.fire();
		expect(names()).toContain("ENTER");
		sender.stop();
	});

	it("a /clear that the registry shows before the view follows it holds the message instead of refusing it", async () => {
		const sender = makeSender();
		const sent = queuePrompt("hello");
		expectCalls([
			LOOK_SCRIPT,
			{
				stdout: look({
					sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
				}),
			},
		]);
		sender.kick(to);
		await settle();
		expect(viewOf(sent.id)).toMatchObject({
			state: "held",
			heldFor: "terminal",
		});
		sender.stop();
	});

	it("a command that opens no panel stays offered until the transcript confirms it", async () => {
		const sender = makeSender();
		const sent = queueCommand("review", "main");
		expectCalls(
			...sendSteps("/review main"),
			lookStep(),
			lookStep(),
			lookStep(),
		);
		sender.kick(to);
		await settle();
		expect(viewOf(sent.id).state).toBe("offered");
		expect(watches[0]?.cancelled).toBe(false);
		sender.stop();
	});

	it("takes the pane's lock for anything else that types there (the plugin card's Load): no step of a send interleaves with it", async () => {
		const sender = makeSender();
		queuePrompt("hello");
		const order: string[] = [];
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const slow = makeSender({
			driver: () => ({
				runScript: async (o) => {
					order.push(NAMES.get(o.script) ?? "OTHER");
					if (o.script === PASTE_SCRIPT) await gate;
					return run(o);
				},
			}),
		});
		expectCalls(...sendSteps("hello"));
		slow.kick(to);
		await settle();
		// the worker is inside its send, waiting at the paste: the Load must not start
		const load = slow.withPane("host", ID, async () => {
			order.push("load-start");
			await new Promise<void>((r) => setImmediate(r));
			order.push("load-end");
			return "done";
		});
		await settle();
		expect(order).toEqual(["LOOK", "PASTE"]);
		release();
		expect(await load).toBe("done");
		expect(order).toEqual([
			"LOOK",
			"PASTE",
			"LOOK",
			"ENTER",
			"load-start",
			"load-end",
		]);
		// another pane is not held up
		expect(await slow.withPane("host", "zzzzzzzzzz", async () => 1)).toBe(1);
		sender.stop();
		slow.stop();
	});

	it("forgets a pane once its held message is gone", async () => {
		const sender = makeSender();
		queuePrompt("hello");
		expectCalls(lookStep({ status: "busy", screen: screens.busy }));
		sender.kick(to);
		await settle();
		expect(sender.trackedPanes).toBe(1);
		// the owner's view is gone, the message is answered, nothing is held any more
		expectCalls(...sendSteps("hello"));
		for (const listener of activity) listener("host", ID);
		await settle();
		await timers.fire();
		expect(sender.trackedPanes).toBe(0);
		sender.stop();
	});

	it("an unconfirmed message ends unconfirmed and is not typed again", async () => {
		const sender = makeSender();
		const sent = queuePrompt("hello");
		expectCalls(...sendSteps("hello"));
		sender.kick(to);
		await settle();
		watches[0]?.update({ sendId: sent.id, outcome: "unconfirmed" });
		await settle();
		expect(viewOf(sent.id).state).toBe("unconfirmed");
		expect(names()).toEqual(["LOOK", "PASTE", "LOOK", "ENTER"]);
		sender.stop();
	});

	it("holds while busy and sends when the session is free", async () => {
		const sender = makeSender();
		const sent = queuePrompt("hello");
		expectCalls(lookStep({ status: "busy", screen: screens.busy }));
		sender.kick(to);
		await settle();
		expect(names()).toEqual(["LOOK"]);
		expect(viewOf(sent.id)).toMatchObject({ state: "held", heldFor: "busy" });
		expectCalls(...sendSteps("hello"));
		for (const listener of activity) listener("host", ID);
		await settle();
		expect(names()).toEqual(["LOOK", "LOOK", "PASTE", "LOOK", "ENTER"]);
		watches[0]?.update({ sendId: sent.id, outcome: "delivered" });
		expect(viewOf(sent.id).state).toBe("submitted");
		sender.stop();
	});

	it("a held draft is retried every 3 s while the view is open", async () => {
		const sender = makeSender();
		const sent = queuePrompt("hello");
		expectCalls(lookStep({ screen: screens.draft }));
		sender.kick(to);
		await settle();
		expect(viewOf(sent.id)).toMatchObject({ state: "held", heldFor: "draft" });
		expect(timers.count()).toBe(1);
		// still a draft: held again, the timer is armed again
		expectCalls(lookStep({ screen: screens.draft }));
		await timers.fire();
		expect(names()).toEqual(["LOOK", "LOOK"]);
		expect(timers.count()).toBe(1);
		expectCalls(...sendSteps("hello"));
		await timers.fire();
		expect(names()).toEqual(["LOOK", "LOOK", "LOOK", "PASTE", "LOOK", "ENTER"]);
		expect(TMUX_RETRY_MS).toBe(3_000);
		watches[0]?.update({ sendId: sent.id, outcome: "delivered" });
		await settle();
		expect(viewOf(sent.id).state).toBe("submitted");
		// the last timer finds nothing held: it does nothing and does not start another
		const before = calls.length;
		await timers.fire();
		expect(calls).toHaveLength(before);
		expect(timers.count()).toBe(0);
		sender.stop();
	});

	it("does not retry a held message after its view closed", async () => {
		const sender = makeSender();
		queuePrompt("hello");
		expectCalls(lookStep({ screen: screens.draft }));
		sender.kick(to);
		await settle();
		viewOpen = false;
		await timers.fire();
		expect(names()).toEqual(["LOOK"]);
		expect(timers.count()).toBe(0);
		sender.stop();
	});

	it("messages of one pane are typed one after the other, never interleaved", async () => {
		const sender = makeSender();
		const first = queuePrompt("one");
		const second = queuePrompt("two");
		expectCalls(...sendSteps("one"));
		sender.kick(to);
		sender.kick(to);
		await settle();
		// the second waits behind the first until the transcript confirmed it
		expect(names()).toEqual(["LOOK", "PASTE", "LOOK", "ENTER"]);
		expect(viewOf(second.id).state).toBe("queued");
		expectCalls(...sendSteps("two"));
		watches[0]?.update({ sendId: first.id, outcome: "delivered" });
		await settle();
		expect(names()).toEqual([
			"LOOK",
			"PASTE",
			"LOOK",
			"ENTER",
			"LOOK",
			"PASTE",
			"LOOK",
			"ENTER",
		]);
		expect(calls.filter((c) => c.name === "PASTE").map((c) => c.stdin)).toEqual(
			["one", "two"],
		);
		sender.stop();
	});

	it("a refusal after the paste is final and says the text sits in the prompt", async () => {
		const sender = makeSender();
		const sent = queuePrompt("hello");
		expectCalls(
			lookStep(),
			[PASTE_SCRIPT],
			lookStep({ status: "waiting", screen: screens.dialog }),
		);
		sender.kick(to);
		await settle();
		expect(viewOf(sent.id)).toMatchObject({
			state: "refused",
			refusedFor: "dialog-opened",
			pasted: true,
		});
		expect(timers.count()).toBe(0);
		expect(watches).toHaveLength(0);
		sender.stop();
	});

	it("the next message goes on after a final refusal", async () => {
		const sender = makeSender();
		const first = queuePrompt("one");
		queuePrompt("two");
		expectCalls(
			lookStep(),
			[PASTE_SCRIPT],
			lookStep({ screen: screens.idle }),
			...sendSteps("two"),
		);
		sender.kick(to);
		await settle();
		expect(viewOf(first.id)).toMatchObject({
			refusedFor: "not-in-prompt",
			pasted: true,
		});
		expect(calls.filter((c) => c.name === "ENTER")).toHaveLength(1);
		sender.stop();
	});

	it("a machine that did not answer before the paste holds the message; after the paste it ends", async () => {
		const sender = makeSender();
		const sent = queuePrompt("hello");
		expectCalls([LOOK_SCRIPT, { code: 255 }]);
		sender.kick(to);
		await settle();
		expect(viewOf(sent.id)).toMatchObject({
			state: "held",
			heldFor: "unreachable",
		});
		expectCalls(lookStep(), [PASTE_SCRIPT], [LOOK_SCRIPT, new Error("ssh")]);
		await timers.fire();
		expect(viewOf(sent.id)).toMatchObject({ state: "error", pasted: true });
		sender.stop();
	});

	it("a saved server that was cut after the paste: neod says it cannot know, and never sends it again", async () => {
		const sender = makeSender();
		const target = "srv-0a1b2c3d";
		const key: InboxKey = { target, claudeSession: A };
		const sent = inbox.enqueue(key, {
			source: "tmux",
			kind: "prompt",
			text: "hello",
			clientId: "x",
			owner: "login1",
			audit: {},
		});
		expectCalls(lookStep(), [PASTE_SCRIPT], [LOOK_SCRIPT, new Error("ssh")]);
		sender.kick({ target, terminalId: ID, claudeSession: A });
		await settle();
		expect(inbox.sends(key).find((v) => v.id === sent.id)).toMatchObject({
			state: "unconfirmed",
			pasted: true,
		});
		const asked = calls.length;
		sender.kick({ target, terminalId: ID, claudeSession: A });
		await settle();
		expect(calls).toHaveLength(asked);
		sender.stop();
	});

	it("uses the hook state of the session", async () => {
		const sender = makeSender();
		const sent = queuePrompt("hello");
		hook = {
			session: A,
			status: "waiting",
			waitingFor: "permission prompt",
			pausedForBackground: false,
			agents: [],
			lastEvent: "Notification",
			updatedAt: NOW_MS / 1000 - 1,
		};
		expectCalls(lookStep());
		sender.kick(to);
		await settle();
		expect(viewOf(sent.id)).toMatchObject({
			state: "held",
			heldFor: "waiting",
		});
		expect(names()).toEqual(["LOOK"]);
		sender.stop();
	});

	it("a stop goes first and presses Escape only while busy", async () => {
		const sender = makeSender();
		const prompt = queuePrompt("hello");
		const stop = queueStop();
		expectCalls(
			lookStep({ status: "busy", screen: screens.busy }),
			[KEY_SCRIPT],
			// the prompt is next, and Claude still works: it is held, nothing is typed
			lookStep({ status: "busy", screen: screens.busy }),
		);
		sender.kick(to);
		await settle();
		expect(viewOf(stop.id).state).toBe("stopped");
		expect(calls[1]?.args).toEqual([ID, String(PID), "%3", "777", "stop"]);
		expect(viewOf(prompt.id)).toMatchObject({ state: "held", heldFor: "busy" });
		expect(names()).toEqual(["LOOK", "KEY", "LOOK"]);
		sender.stop();
	});

	it("a stop while Claude is idle is refused and nothing is pressed", async () => {
		const sender = makeSender();
		const stop = queueStop();
		expectCalls(lookStep());
		sender.kick(to);
		await settle();
		expect(viewOf(stop.id)).toMatchObject({
			state: "refused",
			refusedFor: "not-busy",
		});
		expect(names()).toEqual(["LOOK"]);
		sender.stop();
	});

	it("does nothing without an open view, and answers when the pane lost Claude Code", async () => {
		const sender = makeSender();
		const sent = queuePrompt("hello");
		viewOpen = false;
		sender.kick(to);
		await settle();
		expect(calls).toHaveLength(0);
		expect(sender.available(to)).toBe(false);
		viewOpen = true;
		expect(sender.available(to)).toBe(true);
		expectCalls([LOOK_SCRIPT, { code: 3 }]);
		sender.kick(to);
		await settle();
		expect(viewOf(sent.id)).toMatchObject({
			state: "refused",
			refusedFor: "not-live",
		});
		sender.stop();
	});

	it("a message to a stopped or background Claude is held, not refused, and goes when Claude is back", async () => {
		const sender = makeSender();
		const sent = queuePrompt("hello");
		expectCalls([LOOK_SCRIPT, { code: 8 }]);
		sender.kick(to);
		await settle();
		expect(viewOf(sent.id)).toMatchObject({
			state: "held",
			heldFor: "stopped",
		});
		sender.stop();
	});

	it("Claude stopped after the paste: the message is not tried again by itself, it ends as not confirmed", async () => {
		for (const steps of [
			// stopped between the paste and the second look
			[lookStep(), [PASTE_SCRIPT], [LOOK_SCRIPT, { code: 8 }]],
			// stopped between the second look and Enter
			[
				lookStep(),
				[PASTE_SCRIPT],
				lookStep({ screen: screens.shows("hello") }),
				[ENTER_SCRIPT, { code: 8 }],
			],
		] as Step[][]) {
			calls = [];
			queue = [];
			const sender = makeSender();
			const sent = queuePrompt("hello");
			expectCalls(...steps);
			sender.kick(to);
			await settle();
			// the text was pasted: the row says it sits in the prompt (and offers the terminal), not "Send again"
			expect(viewOf(sent.id)).toMatchObject({
				state: "unconfirmed",
				pasted: true,
			});
			// nothing more is typed, however long Claude stays stopped and whatever the owner does afterwards
			const before = calls.length;
			await timers.fire();
			sender.kick(to);
			await settle();
			expect(calls).toHaveLength(before);
			sender.stop();
		}
	});

	it("Claude stopped before anything was typed: the paste refused with the stopped code stays held, without a pasted text", async () => {
		const sender = makeSender();
		const sent = queuePrompt("hello");
		expectCalls(lookStep(), [PASTE_SCRIPT, { code: 8 }]);
		sender.kick(to);
		await settle();
		expect(viewOf(sent.id)).toMatchObject({
			state: "held",
			heldFor: "stopped",
		});
		expect(viewOf(sent.id).pasted).not.toBe(true);
		sender.stop();
	});

	it("a failed watch ends the message and the text is reported as sitting in the prompt", async () => {
		const sender = makeSender({
			service: {
				live: () => liveNow,
				pane: () => paneNow,
				watchDelivery: () => {
					throw new Error("closed");
				},
				onActivity: () => () => {},
			},
		});
		const sent = queuePrompt("hello");
		expectCalls(...sendSteps("hello").slice(0, 3));
		sender.kick(to);
		await settle();
		expect(names()).not.toContain("ENTER");
		expect(viewOf(sent.id)).toMatchObject({
			state: "refused",
			refusedFor: "not-watched",
			pasted: true,
		});
		sender.stop();
	});

	it("peek and close wait for the pane's worker", async () => {
		const sender = makeSender();
		queuePrompt("hello");
		const order: string[] = [];
		const wrapped: RunScript = async (o) => {
			order.push(NAMES.get(o.script) ?? "OTHER");
			return run(o);
		};
		const slow = makeSender({ driver: () => ({ runScript: wrapped }) });
		expectCalls(
			...sendSteps("hello"),
			lookStep(),
			[CAPTURE_SCRIPT, { stdout: "sum 5 100\nscreen\nscreen text" }],
			[CAPTURE_SCRIPT, { stdout: "sum 5 100\nscreen\nscreen text" }],
		);
		slow.kick(to);
		const peeked = slow.peek("host", ID);
		await settle();
		const result = await peeked;
		expect(order).toEqual([
			"LOOK",
			"PASTE",
			"LOOK",
			"ENTER",
			"LOOK",
			"CAPTURE",
			"CAPTURE",
		]);
		expect(result).toMatchObject({ stable: true, panel: false });
		sender.stop();
		slow.stop();
	});

	it("closeOverlay presses Escape with the peeked checksum and refuses without Claude Code", async () => {
		const sender = makeSender();
		const panelLook = () =>
			lookStep({
				status: "waiting",
				waitingFor: "dialog open",
				screen: "Status\n  Esc to close",
			});
		expectCalls(panelLook(), [KEY_SCRIPT]);
		expect(await sender.closeOverlay("host", ID, "5 100")).toEqual({
			ok: true,
		});
		expect(calls[1]?.args).toEqual([
			ID,
			String(PID),
			"%3",
			"777",
			"close",
			"5 100",
		]);
		await expect(sender.closeOverlay("host", ID, "1;2")).rejects.toThrow();
		liveNow = null;
		expect(await sender.closeOverlay("host", ID, "5 100")).toMatchObject({
			ok: false,
			reason: "not-live",
		});
		sender.stop();
	});

	it("drives a machine through its driver target", async () => {
		const sender = makeSender();
		const to2 = { target: "vm1", terminalId: ID, claudeSession: A };
		const key2: InboxKey = { target: "vm1", claudeSession: A };
		inbox.enqueue(key2, {
			source: "tmux",
			kind: "prompt",
			text: "hi",
			clientId: "x",
			owner: "login1",
			audit: {},
		});
		expectCalls([
			LOOK_SCRIPT,
			{ stdout: look({ status: "busy", screen: screens.busy }) },
		]);
		sender.kick(to2);
		await settle();
		expect(calls[0]?.target).toBe("vm1");
		sender.stop();
	});
});
