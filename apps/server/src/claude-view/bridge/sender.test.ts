import { beforeEach, describe, expect, it } from "vitest";
import { ArmRegistry } from "./arm.js";
import { CHECKED_CLAUDE_VERSIONS } from "./commands.js";
import { BridgeInbox, type InboxKey } from "./inbox.js";
import type { PollRequest } from "./protocol.js";
import {
	ClaudeSender,
	ClaudeSendRefused,
	type SendInput,
	type SendRefusal,
	type SendTarget,
	type TmuxRoute,
} from "./sender.js";

const A = "11111111-1111-4111-8111-111111111111";
const T = "abcdefghij";
const K: InboxKey = { target: "host", claudeSession: A };
const TO: SendTarget = { target: "host", terminalId: T, claudeSession: A };

let now: number;
let inbox: BridgeInbox;
let arms: ArmRegistry;
let sender: ClaudeSender;
let owner: string[];
let n: number;

beforeEach(() => {
	now = 10_000_000;
	n = 0;
	owner = [];
	inbox = new BridgeInbox({ now: () => now });
	arms = new ArmRegistry(() => now);
	sender = new ClaudeSender({
		inbox,
		arms,
		now: () => now,
		ownerCommands: () => owner,
	});
});

const poll = (over: Partial<PollRequest> = {}) =>
	inbox.poll("host", {
		v: 1,
		session: A,
		state: "idle",
		paused: false,
		acks: [],
		...over,
	});
const clientId = () =>
	`00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
type Unsent<T> = T extends unknown
	? Omit<T, "clientId"> & { clientId?: string }
	: never;
const send = (input: Unsent<SendInput>, to = TO, by = "login1") =>
	sender.send(by, to, { clientId: clientId(), ...input } as SendInput, {
		machine: "host",
	});
const ready = () => {
	arms.arm("login1", T);
	poll();
};
const refusal = (fn: () => unknown): SendRefusal | undefined => {
	try {
		fn();
	} catch (error) {
		if (error instanceof ClaudeSendRefused) return error.reason;
		throw error;
	}
	return undefined;
};

describe("the order of the checks", () => {
	it("refuses a send that is not armed, and accepts it once armed", () => {
		poll();
		expect(refusal(() => send({ kind: "prompt", text: "hi" }))).toBe(
			"not-armed",
		);
		arms.arm("login1", T);
		expect(send({ kind: "prompt", text: "hi" }).view.state).toBe("queued");
	});

	it("refuses when no mod polls for the session, or it is paused, or Claude is not there", () => {
		arms.arm("login1", T);
		expect(
			refusal(() =>
				send({ kind: "prompt", text: "hi" }, { ...TO, claudeSession: null }),
			),
		).toBe("no-claude");
		expect(refusal(() => send({ kind: "prompt", text: "hi" }))).toBe(
			"mod-not-loaded",
		);
		poll({ paused: true });
		expect(refusal(() => send({ kind: "prompt", text: "hi" }))).toBe(
			"mod-paused",
		);
		poll({ paused: false });
		expect(send({ kind: "prompt", text: "hi" }).view.state).toBe("queued");
	});

	it("a stale mod (no poll for 10 s) is not loaded", () => {
		ready();
		now += 10_001;
		expect(refusal(() => send({ kind: "prompt", text: "hi" }))).toBe(
			"mod-not-loaded",
		);
	});
});

describe("delivery and the unlock", () => {
	it("the same clientId twice queues one message", () => {
		ready();
		const id = clientId();
		const first = send({ kind: "prompt", text: "hi", clientId: id });
		const again = send({ kind: "prompt", text: "hi", clientId: id });
		expect(again.view.id).toBe(first.view.id);
		expect(again.duplicate).toBe(true);
		expect(first.duplicate).toBeUndefined();
		expect(inbox.sends(K)).toHaveLength(1);
	});

	it("a message accepted while armed is still delivered after the arm ran out", () => {
		ready();
		const sent = send({ kind: "prompt", text: "later" });
		now += 11 * 60_000;
		const offered = poll();
		expect(offered).toEqual([
			{ id: sent.view.id, kind: "prompt", text: "later" },
		]);
		expect(refusal(() => send({ kind: "prompt", text: "new" }))).toBe(
			"not-armed",
		);
	});

	it("disarm cancels what waits, only that owner's", () => {
		ready();
		arms.arm("login2", T);
		send({ kind: "prompt", text: "a" });
		send({ kind: "prompt", text: "b" });
		send({ kind: "prompt", text: "c" }, TO, "login2");
		expect(sender.disarm("login1", TO)).toBe(2);
		expect(inbox.sends(K).map((s) => s.state)).toEqual([
			"cancelled",
			"cancelled",
			"queued",
		]);
		expect(arms.armedUntil("login1", T)).toBeNull();
		expect(arms.armedUntil("login2", T)).not.toBeNull();
		expect(sender.disarm("login1", { ...TO, claudeSession: null })).toBe(0);
	});

	it("cancel takes back a message that waits, with or without the unlock, only the sender's own", () => {
		ready();
		const sent = send({ kind: "prompt", text: "a" });
		expect(sender.cancel("login1", TO, sent.view.id).state).toBe("cancelled");
		const second = send({ kind: "prompt", text: "b" });
		poll(); // offered
		expect(() => sender.cancel("login1", TO, second.view.id)).toThrow(
			/cannot be cancelled/i,
		);
		const third = send({ kind: "prompt", text: "c" });
		expect(() => sender.cancel("login2", TO, third.view.id)).toThrow(
			/cannot be cancelled/i,
		);
		// the unlock ran out: taking something back is never dangerous
		arms.disarm("login1", T);
		expect(sender.cancel("login1", TO, third.view.id).state).toBe("cancelled");
	});
});

describe("what may be sent", () => {
	it("refuses blocked, unlisted and unknown commands and bad names", () => {
		ready();
		expect(refusal(() => send({ kind: "command", command: "logout" }))).toBe(
			"command-blocked",
		);
		expect(refusal(() => send({ kind: "command", command: "forecast" }))).toBe(
			"command-not-allowed",
		);
		expect(refusal(() => send({ kind: "command", command: "../x" }))).toBe(
			"bad-name",
		);
		owner = ["forecast"];
		// the mod has not listed its commands yet: a name that is not a safe built-in cannot be shown to be a plugin's
		expect(refusal(() => send({ kind: "command", command: "forecast" }))).toBe(
			"command-unknown",
		);
		poll({
			commands: [
				{ name: "context", description: "c", source: "builtin" },
				{ name: "forecast", description: "f", source: "plugin" },
			],
		});
		expect(send({ kind: "command", command: "forecast" }).view.state).toBe(
			"queued",
		);
		poll({
			commands: [{ name: "context", description: "c", source: "builtin" }],
		});
		expect(refusal(() => send({ kind: "command", command: "forecast" }))).toBe(
			"command-unknown",
		);
		expect(send({ kind: "command", command: "context" }).view.preview).toBe(
			"/context",
		);
	});

	it("an owner-listed name that is a built-in, an alias or the mod's own is refused", () => {
		ready();
		owner = ["permissions", "add-dir", "neo-status", "log-out", "forecast"];
		poll({
			commands: [
				{ name: "permissions", description: "p", source: "builtin" },
				{ name: "add-dir", description: "a", source: "builtin" },
				{ name: "neo-status", description: "s", source: "plugin" },
				{ name: "forecast", description: "f", source: "plugin" },
			],
		});
		expect(
			refusal(() => send({ kind: "command", command: "permissions" })),
		).toBe("command-not-allowed");
		expect(refusal(() => send({ kind: "command", command: "add-dir" }))).toBe(
			"command-not-allowed",
		);
		expect(
			refusal(() => send({ kind: "command", command: "neo-status" })),
		).toBe("command-blocked");
		expect(refusal(() => send({ kind: "command", command: "log-out" }))).toBe(
			"command-blocked",
		);
		expect(send({ kind: "command", command: "forecast" }).view.state).toBe(
			"queued",
		);
	});

	it("a command that opens a panel in the terminal is not sent from the chat", () => {
		ready();
		poll({
			commands: ["usage", "cost", "model", "context"].map((name) => ({
				name,
				description: "",
				source: "builtin",
			})),
		});
		for (const command of ["usage", "cost"])
			expect(refusal(() => send({ kind: "command", command }))).toBe(
				"command-panel",
			);
		expect(refusal(() => send({ kind: "command", command: "model" }))).toBe(
			"command-panel",
		);
		expect(
			send({ kind: "command", command: "model", args: "haiku" }).view.state,
		).toBe("queued");
		expect(send({ kind: "command", command: "context" }).view.state).toBe(
			"queued",
		);
	});

	it("refuses text and arguments the mod would not type", () => {
		ready();
		expect(refusal(() => send({ kind: "prompt", text: "   " }))).toBe("empty");
		expect(
			refusal(() => send({ kind: "prompt", text: "x".repeat(65_537) })),
		).toBe("too-long");
		expect(refusal(() => send({ kind: "prompt", text: "/usage" }))).toBe(
			"slash",
		);
		expect(refusal(() => send({ kind: "prompt", text: "!ls" }))).toBe("bang");
		expect(
			refusal(() => send({ kind: "command", command: "model", args: "a\nb" })),
		).toBe("args-multi-line");
		expect(
			refusal(() =>
				send({ kind: "command", command: "model", args: "x".repeat(501) }),
			),
		).toBe("args-too-long");
	});

	it("the queue and /clear limits come through as refusals", () => {
		ready();
		for (let i = 0; i < 10; i++) send({ kind: "prompt", text: `m${i}` });
		expect(refusal(() => send({ kind: "prompt", text: "eleven" }))).toBe(
			"queue-full",
		);
		const other = { ...TO, terminalId: "klmnopqrst" };
		arms.arm("login1", "klmnopqrst");
		const B = "22222222-2222-4222-8222-222222222222";
		inbox.poll("host", {
			v: 1,
			session: B,
			state: "idle",
			paused: false,
			acks: [],
		});
		const toB = { ...other, claudeSession: B };
		send({ kind: "command", command: "clear" }, toB);
		expect(refusal(() => send({ kind: "prompt", text: "x" }, toB))).toBe(
			"clear-pending",
		);
	});
});

describe("rate and stop", () => {
	it("twenty sends a minute, a stop is never rate limited", () => {
		ready();
		poll({ turn: true, state: "busy" });
		let sent = 0;
		for (; sent < 20; sent++) {
			send({ kind: "prompt", text: `m${sent}` });
			// settle it so the queue does not fill
			const offered = poll({ turn: true, state: "busy" });
			const first = offered[0];
			if (first)
				poll({
					turn: true,
					state: "busy",
					acks: [{ id: first.id, outcome: "submitted" }],
				});
		}
		expect(refusal(() => send({ kind: "prompt", text: "21" }))).toBe("rate");
		expect(send({ kind: "stop" }).view.kind).toBe("stop");
		now += 60_001;
		poll({ turn: true, state: "busy" });
		expect(send({ kind: "prompt", text: "after a minute" }).view.state).toBe(
			"queued",
		);
	});

	it("a stop needs a running turn", () => {
		ready();
		expect(refusal(() => send({ kind: "stop" }))).toBe("not-busy");
		poll({ turn: true });
		expect(send({ kind: "stop" }).view.state).toBe("queued");
		poll({ state: "busy" });
		expect(send({ kind: "stop" }).view.kind).toBe("stop");
	});
});

describe("the audit facts", () => {
	it("never carry the text or the arguments", () => {
		ready();
		const { audit } = send({
			kind: "command",
			command: "model",
			args: "secret-arg",
		});
		expect(audit).toEqual({ kind: "command", command: "model", length: 10 });
		const prompt = send({ kind: "prompt", text: "SECRET PROMPT" });
		expect(prompt.audit).toEqual({ kind: "prompt", length: 13 });
		expect(JSON.stringify(prompt.audit)).not.toContain("SECRET");
		poll({ turn: true });
		expect(send({ kind: "stop" }).audit).toEqual({ kind: "stop", length: 0 });
	});

	it("hands the audit context to the inbox, so the settled row can use it", () => {
		const settled: Record<string, unknown>[] = [];
		const box = new BridgeInbox({
			now: () => now,
			onSettled: (_k, _v, audit) => void settled.push(audit),
		});
		const s = new ClaudeSender({
			inbox: box,
			arms,
			now: () => now,
			ownerCommands: () => [],
		});
		arms.arm("login1", T);
		box.poll("host", {
			v: 1,
			session: A,
			state: "idle",
			paused: false,
			acks: [],
		});
		const sent = s.send(
			"login1",
			TO,
			{ kind: "prompt", text: "x", clientId: clientId() },
			{
				machine: "host",
				actor: "owner",
			},
		);
		box.poll("host", {
			v: 1,
			session: A,
			state: "idle",
			paused: false,
			acks: [{ id: sent.view.id, outcome: "submitted" }],
		});
		expect(settled).toEqual([
			{ machine: "host", actor: "owner", kind: "prompt", length: 1 },
		]);
	});
});

describe("commands", () => {
	it("lists the mod's commands with whether neo allows them, without the blocked ones", () => {
		owner = ["forecast"];
		poll({
			commands: [
				{ name: "usage", description: "Show usage", source: "builtin" },
				{ name: "forecast", description: "F", source: "plugin", plugin: "fc" },
				{ name: "review", description: "R", source: "plugin" },
				{ name: "login", description: "L", source: "builtin" },
			],
		});
		expect(sender.commands(TO)).toEqual([
			{
				name: "usage",
				description: "Show usage",
				source: "builtin",
				allowed: false,
				panel: true,
			},
			{
				name: "forecast",
				description: "F",
				source: "plugin",
				plugin: "fc",
				allowed: true,
			},
			{ name: "review", description: "R", source: "plugin", allowed: false },
		]);
	});

	it("falls back to the safe built-ins and the owner's list when the mod reported none", () => {
		owner = ["forecast"];
		expect(sender.commands(TO).map((c) => [c.name, c.allowed])).toEqual([
			["clear", true],
			["compact", true],
			["context", true],
			["cost", false], // opens a panel
			["forecast", false], // not listed by the mod yet: it cannot be sent
			["model", true],
			["usage", false],
		]);
		expect(sender.commands({ ...TO, claudeSession: null })).toHaveLength(7);
	});
});

describe("the tmux route", () => {
	let kicks: SendTarget[];
	let available: boolean;
	let version: string | undefined;
	beforeEach(() => {
		kicks = [];
		available = true;
		version = "2.1.353";
		const route: TmuxRoute = {
			available: () => available,
			kick: (to) => void kicks.push(to),
			claudeVersion: () => version,
		};
		sender.setTmux(route);
		arms.arm("login1", T);
	});

	it("without the mod, a message takes the tmux route under the same checks", () => {
		const unarmed = "login2";
		expect(
			refusal(() => send({ kind: "prompt", text: "hi" }, TO, unarmed)),
		).toBe("not-armed");
		expect(refusal(() => send({ kind: "prompt", text: "/x" }))).toBe("slash");
		expect(refusal(() => send({ kind: "prompt", text: "!ls" }))).toBe("bang");
		expect(refusal(() => send({ kind: "prompt", text: "  " }))).toBe("empty");
		expect(refusal(() => send({ kind: "command", command: "logout" }))).toBe(
			"command-blocked",
		);
		expect(refusal(() => send({ kind: "command", command: "neo-pause" }))).toBe(
			"command-blocked",
		);
		expect(refusal(() => send({ kind: "command", command: "forecast" }))).toBe(
			"command-not-allowed",
		);
		expect(
			refusal(() =>
				send({ kind: "command", command: "context", args: "a\nb" }),
			),
		).toBe("args-multi-line");
		expect(kicks).toEqual([]);
		const sent = send({ kind: "prompt", text: "hi" });
		expect(sent.view).toMatchObject({ state: "queued", source: "tmux" });
		expect(kicks).toEqual([TO]);
	});

	it("the rate and the queue limit apply", () => {
		for (let i = 0; i < 10; i++) send({ kind: "prompt", text: `m${i}` });
		expect(refusal(() => send({ kind: "prompt", text: "m10" }))).toBe(
			"queue-full",
		);
	});

	it("the 21st message of a minute is refused", () => {
		for (let i = 0; i < 20; i++) {
			// settle each one so the queue limit does not come first
			const view = send({ kind: "prompt", text: `m${i}` }).view;
			inbox.next(K, "tmux");
			inbox.mark(K, view.id, "submitted");
		}
		expect(refusal(() => send({ kind: "prompt", text: "m20" }))).toBe("rate");
		now += 61_000;
		expect(send({ kind: "prompt", text: "m21" }).view.state).toBe("queued");
	});

	it("the safe commands and the owner's list are sent, panel commands too, and nothing waits for the mod's list", () => {
		owner = ["forecast"];
		for (const command of ["context", "usage", "cost", "model", "forecast"]) {
			const sent = send({
				kind: "command",
				command,
				args: command === "model" ? "sonnet" : "",
			});
			expect(sent.view).toMatchObject({ source: "tmux", command });
		}
		const commands = sender.commands(TO);
		expect(commands.find((c) => c.name === "forecast")).toMatchObject({
			allowed: true,
		});
		expect(commands.find((c) => c.name === "usage")).toMatchObject({
			allowed: true,
		});
		expect(commands.find((c) => c.name === "usage")?.panel).toBeUndefined();
		expect(commands.some((c) => c.name === "logout")).toBe(false);
	});

	it("the owner's commands beyond the six safe ones are typed only for a Claude Code version neo has checked; any other version is refused with its own reason", () => {
		owner = ["forecast"];
		expect(CHECKED_CLAUDE_VERSIONS).toEqual(["2.1.353"]);
		const trySend = (command: string) =>
			refusal(() => send({ kind: "command", command }));
		// the checked version: the owner's name is sent
		expect(trySend("forecast")).toBeUndefined();
		for (const other of ["2.1.354", "2.2.0", "2.1.35", "", undefined]) {
			version = other;
			expect(trySend("forecast"), String(other)).toBe("command-version");
			// the six safe ones need no list
			expect(trySend("context"), String(other)).toBeUndefined();
			// a built-in stays a built-in on every version
			expect(trySend("status"), String(other)).toBe("command-not-allowed");
			expect(
				sender.commands(TO).find((c) => c.name === "forecast"),
				String(other),
			).toMatchObject({ allowed: false });
			expect(
				sender.commands(TO).find((c) => c.name === "context"),
			).toMatchObject({ allowed: true });
		}
		version = "2.1.353";
		expect(
			sender.commands(TO).find((c) => c.name === "forecast"),
		).toMatchObject({ allowed: true });
	});

	it("the mod route does not look at the version", () => {
		owner = ["forecast"];
		version = "9.9.9";
		poll({
			commands: [{ name: "forecast", description: "f", source: "plugin" }],
		});
		expect(send({ kind: "command", command: "forecast" }).view.source).toBe(
			"mod",
		);
	});

	it("both routes refuse the same names: the built-ins, their aliases and the mod's own, even when the owner lists them", () => {
		const names = [
			"status",
			"config",
			"permissions",
			"add-dir",
			"settings",
			"plugins",
			"reset",
			"new",
			"todos",
			"neo-status",
			"login",
		];
		owner = [...names, "forecast"];
		const refusedOnTmux = names.filter((command) => {
			try {
				send({ kind: "command", command });
				return false;
			} catch (error) {
				return error instanceof ClaudeSendRefused;
			}
		});
		expect(refusedOnTmux).toEqual(names);
		// the mod route, with a list that carries the same names as the built-ins they are
		inbox = new BridgeInbox({ now: () => now });
		sender = new ClaudeSender({
			inbox,
			arms,
			now: () => now,
			ownerCommands: () => owner,
		});
		poll({
			commands: [
				...names
					.filter((name) => name !== "neo-status" && name !== "login")
					.map((name) => ({
						name,
						description: "",
						source: "builtin" as const,
					})),
				{ name: "forecast", description: "f", source: "plugin" },
			],
		});
		const refusedOnMod = names.filter(
			(command) =>
				refusal(() => send({ kind: "command", command })) !== undefined,
		);
		expect(refusedOnMod).toEqual(names);
		// and the same plugin command passes on both
		expect(send({ kind: "command", command: "forecast" }).view.source).toBe(
			"mod",
		);
	});

	it("a stop needs no presence on this route", () => {
		const stop = send({ kind: "stop" });
		expect(stop.view).toMatchObject({ kind: "stop", source: "tmux" });
		expect(kicks).toHaveLength(1);
	});

	it("without a tmux route the refusal of the mod route stays, and so when the route cannot type into the pane", () => {
		sender.setTmux(undefined);
		expect(refusal(() => send({ kind: "prompt", text: "hi" }))).toBe(
			"mod-not-loaded",
		);
		sender.setTmux({
			available: () => false,
			kick: () => {},
			claudeVersion: () => version,
		});
		expect(refusal(() => send({ kind: "prompt", text: "hi" }))).toBe(
			"mod-not-loaded",
		);
	});

	it("a loaded mod still wins, and a paused mod is still paused", () => {
		poll();
		const sent = send({ kind: "prompt", text: "hi" });
		expect(sent.view.source).toBe("mod");
		expect(kicks).toEqual([]);
		poll({ paused: true });
		expect(refusal(() => send({ kind: "prompt", text: "again" }))).toBe(
			"mod-paused",
		);
		expect(kicks).toEqual([]);
	});

	it("a retry of the same press queues once and kicks once", () => {
		const id = clientId();
		const first = send({ kind: "prompt", text: "hi", clientId: id });
		const again = send({ kind: "prompt", text: "hi", clientId: id });
		expect(again.duplicate).toBe(true);
		expect(again.view.id).toBe(first.view.id);
		expect(kicks).toHaveLength(1);
	});

	it("panel commands are still refused on the mod route", () => {
		poll();
		expect(refusal(() => send({ kind: "command", command: "usage" }))).toBe(
			"command-panel",
		);
	});
});
