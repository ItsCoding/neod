import { beforeEach, describe, expect, it } from "vitest";
import {
	BridgeInbox,
	INBOX_LIMITS,
	type InboxKey,
	InboxRefused,
	type NewMessage,
	type SendView,
} from "./inbox.js";
import type { Ack, PollRequest } from "./protocol.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const K: InboxKey = { target: "host", claudeSession: A };

let now = 1_000_000;
const clock = {
	advance: (ms: number) => {
		now += ms;
	},
};
let settled: {
	key: InboxKey;
	view: SendView;
	audit: Record<string, unknown>;
}[];
let inbox: BridgeInbox;
let n = 0;

beforeEach(() => {
	now = 1_000_000;
	settled = [];
	n = 0;
	inbox = new BridgeInbox({
		now: () => now,
		onSettled: (key, view, audit) => void settled.push({ key, view, audit }),
	});
});

const req = (
	over: Partial<PollRequest> & { acks?: Ack[] } = {},
): PollRequest => ({
	v: 1,
	session: A,
	state: "idle",
	paused: false,
	acks: [],
	...over,
});
const msg = (over: Partial<NewMessage>): NewMessage => ({
	kind: "prompt",
	text: "x",
	clientId: `c${++n}`,
	owner: "login1",
	audit: { n },
	...over,
});
const prompt = (text: string, over: Partial<NewMessage> = {}) =>
	msg({ kind: "prompt", text, ...over });
const stop = (over: Partial<NewMessage> = {}) =>
	msg({ kind: "stop", text: undefined, ...over });
const ids = (list: { id: string }[]) => list.map((m) => m.id);

describe("one message at a time", () => {
	it("messages go out one at a time in order, a stop jumps the queue", () => {
		const a = inbox.enqueue(K, prompt("one"));
		const b = inbox.enqueue(K, prompt("two"));
		expect(ids(inbox.poll("host", req()))).toEqual([a.id]);
		expect(inbox.poll("host", req())).toEqual([]); // a is offered
		const s = inbox.enqueue(K, stop());
		expect(
			ids(
				inbox.poll("host", req({ acks: [{ id: a.id, outcome: "held:busy" }] })),
			),
		).toEqual([s.id]);
		expect(
			ids(
				inbox.poll("host", req({ acks: [{ id: s.id, outcome: "stopped" }] })),
			),
		).toEqual([a.id]);
		expect(
			ids(
				inbox.poll("host", req({ acks: [{ id: a.id, outcome: "submitted" }] })),
			),
		).toEqual([b.id]);
	});

	it("an offered message is never offered again, it times out as unconfirmed", () => {
		const a = inbox.enqueue(K, prompt("one"));
		inbox.poll("host", req());
		clock.advance(179_000);
		expect(inbox.poll("host", req())).toEqual([]);
		clock.advance(2_000);
		inbox.sweep();
		expect(inbox.sends(K)[0]).toMatchObject({ id: a.id, state: "unconfirmed" });
		expect(inbox.poll("host", req())).toEqual([]);
		expect(settled).toHaveLength(1);
	});

	it("a held message is offered again and keeps its reason for the strip", () => {
		const a = inbox.enqueue(K, prompt("one"));
		inbox.poll("host", req());
		expect(
			ids(
				inbox.poll(
					"host",
					req({ acks: [{ id: a.id, outcome: "held:draft" }] }),
				),
			),
		).toEqual([a.id]);
		expect(inbox.sends(K)[0]).toMatchObject({
			state: "held",
			heldFor: "draft",
		});
		// still in the mod's hands: nothing else goes out, and a late timeout would make it unconfirmed
		expect(inbox.poll("host", req())).toEqual([]);
		expect(
			ids(
				inbox.poll("host", req({ acks: [{ id: a.id, outcome: "held:busy" }] })),
			),
		).toEqual([a.id]);
		expect(inbox.sends(K)[0]).toMatchObject({ state: "held", heldFor: "busy" });
	});

	it("a command's output is kept with its result", () => {
		const c = inbox.enqueue(
			K,
			msg({ kind: "command", command: "context", args: "" }),
		);
		const out = inbox.poll("host", req());
		expect(out).toEqual([
			{ id: c.id, kind: "command", command: "context", args: "" },
		]);
		inbox.poll(
			"host",
			req({
				acks: [{ id: c.id, outcome: "ran", text: "Context: 12k" }],
			}),
		);
		expect(inbox.sends(K)[0]).toMatchObject({
			state: "ran",
			output: "Context: 12k",
			preview: "/context",
			command: "context",
		});
	});

	it("final refusals keep their reason, an error keeps no text", () => {
		const a = inbox.enqueue(K, prompt("one"));
		inbox.poll("host", req());
		inbox.poll(
			"host",
			req({ acks: [{ id: a.id, outcome: "refused:dropped" }] }),
		);
		expect(inbox.sends(K)[0]).toMatchObject({
			state: "refused",
			refusedFor: "dropped",
		});
		const b = inbox.enqueue(K, prompt("two"));
		inbox.poll("host", req());
		inbox.poll(
			"host",
			req({ acks: [{ id: b.id, outcome: "error:SECRET detail" }] }),
		);
		expect(JSON.stringify(inbox.sends(K))).not.toContain("SECRET");
		expect(inbox.sends(K)[1]).toMatchObject({ state: "error" });
	});
});

describe("who gets what", () => {
	it("a poll from another session gets nothing", () => {
		inbox.enqueue(K, prompt("one"));
		expect(inbox.poll("host", req({ session: B }))).toEqual([]);
		expect(inbox.presence({ target: "host", claudeSession: B })).toMatchObject({
			state: "idle",
		});
		expect(inbox.sends(K)[0]?.state).toBe("queued");
	});

	it("a poll from another machine gets nothing", () => {
		inbox.enqueue(K, prompt("one"));
		expect(inbox.poll("vm1", req())).toEqual([]);
		expect(inbox.sends(K)[0]?.state).toBe("queued");
	});

	it("ignores acks for unknown ids and for settled messages", () => {
		const a = inbox.enqueue(K, prompt("one"));
		inbox.poll("host", req());
		expect(() =>
			inbox.poll(
				"host",
				req({ acks: [{ id: "s_nope", outcome: "submitted" }] }),
			),
		).not.toThrow();
		expect(inbox.sends(K)).toHaveLength(1);
		inbox.poll("host", req({ acks: [{ id: a.id, outcome: "submitted" }] }));
		inbox.poll("host", req({ acks: [{ id: a.id, outcome: "error:late" }] }));
		expect(inbox.sends(K)[0]?.state).toBe("submitted");
		expect(settled).toHaveLength(1);
	});

	it("an ack that comes under another session of the machine settles the message (a /clear answers from the new session)", () => {
		const a = inbox.enqueue(K, prompt("one"));
		inbox.poll("host", req());
		inbox.poll(
			"host",
			req({ session: B, acks: [{ id: a.id, outcome: "submitted" }] }),
		);
		expect(inbox.sends(K)[0]?.state).toBe("submitted");
		expect(settled).toHaveLength(1);
	});

	it("an ack that comes under another machine's poll does nothing", () => {
		const a = inbox.enqueue(K, prompt("one"));
		inbox.poll("host", req());
		inbox.poll(
			"vm1",
			req({ session: B, acks: [{ id: a.id, outcome: "submitted" }] }),
		);
		expect(inbox.sends(K)[0]?.state).toBe("offered");
	});

	it("supersede leaves a message the mod took and has not answered: its ack or the timeout ends it", () => {
		const a = inbox.enqueue(K, prompt("in flight"));
		const b = inbox.enqueue(K, prompt("waiting"));
		inbox.poll("host", req());
		inbox.supersede(K);
		expect(inbox.sends(K).map((s) => s.state)).toEqual([
			"offered",
			"superseded",
		]);
		inbox.poll(
			"host",
			req({ session: B, acks: [{ id: a.id, outcome: "ran", text: "ok" }] }),
		);
		expect(inbox.sends(K)[0]?.state).toBe("ran");
		expect(b.id).not.toBe(a.id);
	});

	it("duplicate changes nothing", () => {
		const a = inbox.enqueue(K, prompt("one"));
		inbox.poll("host", req());
		inbox.poll("host", req({ acks: [{ id: a.id, outcome: "duplicate" }] }));
		expect(inbox.sends(K)[0]?.state).toBe("offered");
	});
});

describe("limits", () => {
	it("the same clientId twice queues one message", () => {
		const a = inbox.enqueue(K, prompt("one", { clientId: "c1", owner: "o1" }));
		const again = inbox.enqueue(
			K,
			prompt("one", { clientId: "c1", owner: "o1" }),
		);
		expect(again.id).toBe(a.id);
		expect(inbox.sends(K)).toHaveLength(1);
		const other = inbox.enqueue(
			K,
			prompt("one", { clientId: "c1", owner: "o2" }),
		);
		expect(other.id).not.toBe(a.id);
		expect(inbox.sends(K)).toHaveLength(2);
		clock.advance(INBOX_LIMITS.clientIdMs + 1);
		const later = inbox.enqueue(
			K,
			prompt("one", { clientId: "c1", owner: "o1" }),
		);
		expect(later.id).not.toBe(a.id);
	});

	it("refuses an eleventh waiting message and anything behind a /clear", () => {
		for (let i = 0; i < 10; i++) inbox.enqueue(K, prompt(`m${i}`));
		expect(() => inbox.enqueue(K, prompt("eleven"))).toThrow(InboxRefused);
		try {
			inbox.enqueue(K, prompt("eleven"));
		} catch (error) {
			expect((error as InboxRefused).reason).toBe("queue-full");
		}
		// a Stop is not a queued message
		expect(inbox.enqueue(K, stop()).kind).toBe("stop");

		const K2: InboxKey = { target: "host", claudeSession: B };
		const clear = inbox.enqueue(
			K2,
			msg({ kind: "command", command: "clear", args: "" }),
		);
		try {
			inbox.enqueue(K2, prompt("after"));
			throw new Error("should have refused");
		} catch (error) {
			expect((error as InboxRefused).reason).toBe("clear-pending");
		}
		inbox.poll("host", req({ session: B }));
		inbox.poll(
			"host",
			req({ session: B, acks: [{ id: clear.id, outcome: "ran", text: "" }] }),
		);
		expect(inbox.enqueue(K2, prompt("after")).state).toBe("queued");
	});

	it("waiting messages expire after 30 minutes, cancel and disarm settle them", () => {
		const a = inbox.enqueue(K, prompt("one"));
		inbox.poll("host", req());
		inbox.poll("host", req({ acks: [{ id: a.id, outcome: "held:busy" }] }));
		clock.advance(INBOX_LIMITS.heldTtlMs - 1);
		// the mod answers held again, so the message is offered again just now
		inbox.poll("host", req({ acks: [{ id: a.id, outcome: "held:busy" }] }));
		inbox.sweep();
		expect(inbox.sends(K)[0]?.state).toBe("held");
		clock.advance(2);
		inbox.sweep();
		// the mod holds it right now: it is not offered again, and the mod's answer decides how it ends
		expect(inbox.sends(K)[0]?.state).toBe("held");
		expect(inbox.poll("host", req())).toEqual([]);
		inbox.poll("host", req({ acks: [{ id: a.id, outcome: "held:busy" }] }));
		expect(inbox.sends(K)[0]?.state).toBe("expired");

		const b = inbox.enqueue(K, prompt("two"));
		expect(inbox.cancel(K, b.id)?.state).toBe("cancelled");
		const c = inbox.enqueue(K, prompt("three"));
		inbox.poll("host", req());
		expect(inbox.cancel(K, c.id)).toBeUndefined(); // offered: the mod holds it
		expect(inbox.cancel(K, "s_none")).toBeUndefined();

		const K2: InboxKey = { target: "host", claudeSession: B };
		inbox.enqueue(K2, prompt("x", { owner: "o1" }));
		inbox.enqueue(K2, prompt("y", { owner: "o1" }));
		inbox.enqueue(K2, prompt("z", { owner: "o2" }));
		expect(inbox.cancelWaiting(K2, "o1")).toBe(2);
		expect(inbox.sends(K2).map((s) => s.state)).toEqual([
			"cancelled",
			"cancelled",
			"queued",
		]);
		expect(inbox.cancelWaiting(K2)).toBe(1);
	});

	it("supersede settles every open message of the session", () => {
		const a = inbox.enqueue(K, prompt("one"));
		const b = inbox.enqueue(K, prompt("two"));
		const c = inbox.enqueue(K, prompt("three"));
		inbox.poll("host", req());
		inbox.poll("host", req({ acks: [{ id: a.id, outcome: "held:busy" }] }));
		inbox.supersede(K);
		// a is held and in the mod's hands (offered again): it ends by its next ack
		expect(inbox.sends(K).map((s) => s.state)).toEqual([
			"held",
			"superseded",
			"superseded",
		]);
		inbox.poll(
			"host",
			req({ session: B, acks: [{ id: a.id, outcome: "held:busy" }] }),
		);
		expect(inbox.sends(K).map((s) => s.state)).toEqual([
			"superseded",
			"superseded",
			"superseded",
		]);
		expect(ids(settled.map((s) => s.view)).sort()).toEqual(
			[a.id, b.id, c.id].sort(),
		);
		expect(settled).toHaveLength(3);
	});

	it("keeps the newest 20 sends and drops the oldest settled ones", () => {
		const small = new BridgeInbox({ now: () => now });
		const firstIds: string[] = [];
		for (let i = 0; i < 25; i++) {
			const m = small.enqueue(K, prompt(`m${i}`));
			firstIds.push(m.id);
			small.poll("host", req());
			small.poll("host", req({ acks: [{ id: m.id, outcome: "submitted" }] }));
		}
		const kept = small.sends(K);
		expect(kept).toHaveLength(20);
		expect(kept[0]?.id).toBe(firstIds[5]);
		expect(kept.at(-1)?.id).toBe(firstIds[24]);
	});

	it("caps a command output at 8,000 characters and a preview at 2,000", () => {
		const c = inbox.enqueue(
			K,
			msg({ kind: "command", command: "usage", args: "" }),
		);
		const p = inbox.enqueue(K, prompt("p".repeat(60_000)));
		inbox.poll("host", req());
		inbox.poll(
			"host",
			req({ acks: [{ id: c.id, outcome: "ran", text: "o".repeat(20_000) }] }),
		);
		expect(inbox.sends(K)[0]?.output).toHaveLength(8_000);
		expect(inbox.sends(K).find((s) => s.id === p.id)?.preview).toHaveLength(
			2_000,
		);
		// a preview that is not the whole text says so: "send again" would send a cut text
		expect(inbox.sends(K).find((s) => s.id === p.id)?.cut).toBe(true);
		const short = inbox.enqueue(K, prompt("short"));
		expect(inbox.sends(K).find((s) => s.id === short.id)?.cut).toBeUndefined();
	});
});

describe("presence", () => {
	it("knows whether the mod is loaded, paused and what it can run", () => {
		expect(inbox.loaded(K)).toBe(false);
		const commands = [{ name: "usage", description: "u", source: "builtin" }];
		inbox.poll(
			"host",
			req({ paused: true, turn: true, mod: "0.2.0", state: "busy", commands }),
		);
		expect(inbox.loaded(K)).toBe(true);
		expect(inbox.presence(K)).toMatchObject({
			paused: true,
			turn: true,
			modVersion: "0.2.0",
			state: "busy",
			commands,
		});
		// commands stay from the last poll that had them
		inbox.poll("host", req({ mod: "0.2.0" }));
		expect(inbox.presence(K)?.commands).toEqual(commands);
		clock.advance(10_001);
		expect(inbox.loaded(K)).toBe(false);
	});

	it("a message in the mod's hands keeps it loaded", () => {
		inbox.enqueue(K, prompt("one"));
		inbox.poll("host", req());
		clock.advance(60_000);
		expect(inbox.loaded(K)).toBe(true);
		inbox.sweep();
		clock.advance(130_000);
		inbox.sweep();
		expect(inbox.loaded(K)).toBe(false);
	});
});

describe("onChange", () => {
	it("tells about every change of a session", () => {
		const seen: InboxKey[] = [];
		const off = inbox.onChange((key) => void seen.push(key));
		const a = inbox.enqueue(K, prompt("one"));
		expect(seen).toHaveLength(1);
		inbox.poll("host", req()); // the mod appears and is handed a message
		expect(seen).toHaveLength(2);
		inbox.poll("host", req()); // nothing changed
		expect(seen).toHaveLength(2);
		inbox.poll("host", req({ acks: [{ id: a.id, outcome: "submitted" }] }));
		expect(seen).toHaveLength(3);
		inbox.poll("host", req({ paused: true }));
		expect(seen).toHaveLength(4);
		expect(
			seen.every((k) => k.claudeSession === A && k.target === "host"),
		).toBe(true);
		off();
		inbox.enqueue(K, prompt("two"));
		expect(seen).toHaveLength(4);
	});

	it("a listener that throws does not break the inbox", () => {
		inbox.onChange(() => {
			throw new Error("boom");
		});
		expect(() => inbox.enqueue(K, prompt("one"))).not.toThrow();
	});
});

it("onSettled carries the audit facts the sender handed in", () => {
	const a = inbox.enqueue(
		K,
		prompt("one", { audit: { kind: "prompt", length: 3 } }),
	);
	inbox.poll("host", req());
	inbox.poll("host", req({ acks: [{ id: a.id, outcome: "submitted" }] }));
	expect(settled[0]).toMatchObject({
		key: K,
		view: { id: a.id, state: "submitted" },
		audit: { kind: "prompt", length: 3 },
	});
});

describe("a message the mod has in hand", () => {
	const inHand = (text = "one") => {
		const a = inbox.enqueue(K, prompt(text));
		inbox.poll("host", req());
		// held, and offered again in the same poll
		expect(
			ids(
				inbox.poll("host", req({ acks: [{ id: a.id, outcome: "held:busy" }] })),
			),
		).toEqual([a.id]);
		return a;
	};

	it("a cancel while the mod holds it ends by what the mod did: submitted stays submitted", () => {
		const a = inHand();
		expect(inbox.cancel(K, a.id)?.state).toBe("held");
		expect(inbox.sends(K)[0]?.state).toBe("held");
		expect(settled).toHaveLength(0);
		inbox.poll("host", req({ acks: [{ id: a.id, outcome: "submitted" }] }));
		expect(inbox.sends(K)[0]?.state).toBe("submitted");
		expect(settled.map((s) => s.view.state)).toEqual(["submitted"]);
	});

	it("a cancel the mod answers with held ends cancelled, and the message is not offered again", () => {
		const a = inHand();
		inbox.cancel(K, a.id);
		expect(
			inbox.poll("host", req({ acks: [{ id: a.id, outcome: "held:busy" }] })),
		).toEqual([]);
		expect(inbox.sends(K)[0]?.state).toBe("cancelled");
		expect(settled.map((s) => s.view.state)).toEqual(["cancelled"]);
	});

	it("a second disarm does not count what the first one already took back", () => {
		const a = inHand("one");
		expect(inbox.cancelWaiting(K, "login1")).toBe(1);
		expect(inbox.cancelWaiting(K, "login1")).toBe(0);
		inbox.poll("host", req({ acks: [{ id: a.id, outcome: "held:busy" }] }));
		expect(inbox.sends(K)[0]?.state).toBe("cancelled");
	});

	it("disarm and supersede do the same", () => {
		const a = inHand("one");
		expect(inbox.cancelWaiting(K, "login1")).toBe(1);
		inbox.poll("host", req({ acks: [{ id: a.id, outcome: "submitted" }] }));
		expect(inbox.sends(K)[0]?.state).toBe("submitted");

		const K2: InboxKey = { target: "host", claudeSession: B };
		const b = inbox.enqueue(K2, prompt("two"));
		inbox.poll("host", req({ session: B }));
		inbox.poll(
			"host",
			req({ session: B, acks: [{ id: b.id, outcome: "held:busy" }] }),
		);
		inbox.supersede(K2);
		inbox.poll(
			"host",
			req({ session: B, acks: [{ id: b.id, outcome: "held:busy" }] }),
		);
		expect(inbox.sends(K2)[0]?.state).toBe("superseded");
	});

	it("a message that was only queued is settled at once", () => {
		const a = inbox.enqueue(K, prompt("one"));
		expect(inbox.cancel(K, a.id)?.state).toBe("cancelled");
		expect(settled).toHaveLength(1);
	});

	it("a cancelled message the mod never answers ends unconfirmed at the timeout", () => {
		const a = inHand();
		inbox.cancel(K, a.id);
		clock.advance(INBOX_LIMITS.offeredTimeoutMs);
		inbox.sweep();
		expect(inbox.sends(K)[0]?.state).toBe("unconfirmed");
	});
});

describe("a Stop is short-lived", () => {
	it("one open Stop per session: a second press returns the first", () => {
		const a = inbox.enqueue(K, stop());
		const b = inbox.enqueue(K, stop());
		expect(b.id).toBe(a.id);
	});

	it("a Stop that nobody took expires after 30 s", () => {
		const a = inbox.enqueue(K, stop());
		clock.advance(INBOX_LIMITS.stopTtlMs + 1);
		inbox.sweep();
		expect(inbox.sends(K).find((s) => s.id === a.id)?.state).toBe("expired");
	});

	it("a Stop queued while a follow-up was in the mod's hands is dropped when that follow-up goes in", () => {
		const a = inbox.enqueue(K, prompt("follow-up"));
		inbox.poll("host", req());
		const s = inbox.enqueue(K, stop());
		inbox.poll("host", req({ acks: [{ id: a.id, outcome: "submitted" }] }));
		expect(inbox.sends(K).find((x) => x.id === s.id)?.state).toBe("expired");
		expect(inbox.poll("host", req())).toEqual([]);
	});

	it("a Stop after the prompt went in is offered", () => {
		const a = inbox.enqueue(K, prompt("follow-up"));
		inbox.poll("host", req());
		inbox.poll("host", req({ acks: [{ id: a.id, outcome: "submitted" }] }));
		clock.advance(1);
		const s = inbox.enqueue(K, stop());
		expect(ids(inbox.poll("host", req()))).toEqual([s.id]);
	});
});

describe("one press, one message", () => {
	it("a retry under another session of the machine is the same message", () => {
		const a = inbox.enqueue(K, prompt("one", { clientId: "retry-1" }));
		const K2: InboxKey = { target: "host", claudeSession: B };
		const b = inbox.enqueue(K2, prompt("one", { clientId: "retry-1" }));
		expect(b.id).toBe(a.id);
		expect(inbox.sends(K2)).toEqual([]);
	});

	it("only the sign-in that sent a message can cancel it", () => {
		const a = inbox.enqueue(K, prompt("one", { owner: "login1" }));
		expect(inbox.cancel(K, a.id, "login2")).toBeUndefined();
		expect(inbox.cancel(K, a.id, "login1")?.state).toBe("cancelled");
	});
});

describe("open messages of a machine", () => {
	it("knows which machines have something that is not settled", () => {
		expect(inbox.hasOpen("host")).toBe(false);
		const a = inbox.enqueue(K, prompt("one"));
		expect(inbox.hasOpen("host")).toBe(true);
		expect(inbox.hasOpen("vm")).toBe(false);
		inbox.cancel(K, a.id);
		expect(inbox.hasOpen("host")).toBe(false);
	});
});

describe("the tmux route", () => {
	const tmux = (over: Partial<NewMessage> = {}) =>
		msg({ source: "tmux", ...over });

	it("never offers a tmux message to the mod, and hands it to the tmux worker in order", () => {
		const m1 = inbox.enqueue(K, tmux({ kind: "prompt", text: "one" }));
		const m2 = inbox.enqueue(K, tmux({ kind: "prompt", text: "two" }));
		expect(m1.source).toBe("tmux");
		expect(inbox.poll("host", req())).toEqual([]);
		expect(inbox.loaded(K)).toBe(true); // the poll itself is presence
		const first = inbox.next(K, "tmux");
		expect(first?.view.id).toBe(m1.id);
		expect(first?.view.state).toBe("offered");
		expect(first?.message).toEqual({ id: m1.id, kind: "prompt", text: "one" });
		// one at a time
		expect(inbox.next(K, "tmux")).toBeUndefined();
		inbox.mark(K, m1.id, "submitted");
		expect(inbox.sends(K).find((s) => s.id === m1.id)?.state).toBe("submitted");
		expect(inbox.next(K, "tmux")?.view.id).toBe(m2.id);
	});

	it("a tmux message offered to the worker is not the mod's presence, and a mod message is not the worker's", () => {
		const t = inbox.enqueue(K, tmux({ kind: "prompt", text: "t" }));
		inbox.next(K, "tmux");
		expect(inbox.loaded(K)).toBe(false);
		const m = inbox.enqueue(K, prompt("m"));
		expect(inbox.next(K, "tmux")).toBeUndefined();
		inbox.mark(K, t.id, "submitted");
		expect(inbox.next(K, "tmux")).toBeUndefined();
		expect(ids(inbox.poll("host", req()))).toEqual([m.id]);
	});

	it("a held tmux message is offered again, a refused one is final with pasted kept", () => {
		const m1 = inbox.enqueue(K, tmux({ kind: "prompt", text: "one" }));
		inbox.next(K, "tmux");
		inbox.mark(K, m1.id, "held:draft");
		const held = inbox.sends(K)[0];
		expect(held).toMatchObject({ state: "held", heldFor: "draft" });
		expect(inbox.heldTmux()).toEqual([K]);
		expect(inbox.next(K, "tmux")?.view.id).toBe(m1.id);
		inbox.mark(K, m1.id, "held:terminal");
		expect(inbox.sends(K)[0]).toMatchObject({
			state: "held",
			heldFor: "terminal",
		});
		inbox.next(K, "tmux");
		inbox.mark(K, m1.id, "refused:dialog-opened", { pasted: true });
		expect(inbox.sends(K)[0]).toMatchObject({
			state: "refused",
			refusedFor: "dialog-opened",
			pasted: true,
		});
		expect(inbox.heldTmux()).toEqual([]);
		expect(settled).toHaveLength(1);
		expect(settled[0]?.view.source).toBe("tmux");
		// a final message does not change any more
		inbox.mark(K, m1.id, "submitted");
		expect(inbox.sends(K)[0]?.state).toBe("refused");
		expect(settled).toHaveLength(1);
	});

	it("maps the new held and refused reasons", () => {
		for (const [outcome, held] of [
			["held:terminal", "terminal"],
			["held:unreachable", "unreachable"],
		] as const) {
			const m = inbox.enqueue(K, tmux({ kind: "prompt", text: outcome }));
			inbox.next(K, "tmux");
			inbox.mark(K, m.id, outcome);
			expect(inbox.sends(K).find((s) => s.id === m.id)?.heldFor).toBe(held);
			inbox.cancel(K, m.id);
		}
		for (const reason of [
			"dialog-opened",
			"not-in-prompt",
			"not-live",
		] as const) {
			const m = inbox.enqueue(K, tmux({ kind: "prompt", text: reason }));
			inbox.next(K, "tmux");
			inbox.mark(K, m.id, `refused:${reason}`);
			expect(inbox.sends(K).find((s) => s.id === m.id)?.refusedFor).toBe(
				reason,
			);
		}
	});

	it("only a tmux message can be marked by the worker", () => {
		const m = inbox.enqueue(K, prompt("mod's"));
		inbox.mark(K, m.id, "submitted");
		expect(inbox.sends(K)[0]?.state).toBe("queued");
	});

	it("a tmux stop jumps the queue", () => {
		inbox.enqueue(K, tmux({ kind: "prompt", text: "one" }));
		const s = inbox.enqueue(K, tmux({ kind: "stop", text: undefined }));
		expect(inbox.next(K, "tmux")?.view.id).toBe(s.id);
		inbox.mark(K, s.id, "stopped");
		expect(inbox.sends(K).find((x) => x.id === s.id)?.state).toBe("stopped");
	});

	it("a Stop is handed out while a sent message waits for its confirmation, but a second message is not", () => {
		const m = inbox.enqueue(K, tmux({ kind: "prompt", text: "one" }));
		inbox.enqueue(K, tmux({ kind: "prompt", text: "two" }));
		expect(inbox.next(K, "tmux")?.view.id).toBe(m.id);
		// "one" is offered (Enter pressed, not confirmed yet): "two" waits, a Stop does not
		expect(inbox.next(K, "tmux")).toBeUndefined();
		const s = inbox.enqueue(K, tmux({ kind: "stop", text: undefined }));
		expect(inbox.next(K, "tmux")?.view.id).toBe(s.id);
		expect(inbox.next(K, "tmux")).toBeUndefined();
		inbox.mark(K, s.id, "stopped");
		expect(inbox.sends(K).find((x) => x.id === m.id)?.state).toBe("offered");
	});

	it("/clear pending blocks a tmux enqueue too", () => {
		inbox.enqueue(
			K,
			tmux({ kind: "command", command: "clear", text: undefined }),
		);
		expect(() => inbox.enqueue(K, tmux({ kind: "prompt", text: "x" }))).toThrow(
			InboxRefused,
		);
	});

	it("a held tmux message expires like the mod's, and one the worker holds ends by its answer", () => {
		const waiting = inbox.enqueue(K, tmux({ kind: "prompt", text: "w" }));
		inbox.next(K, "tmux");
		inbox.mark(K, waiting.id, "held:busy");
		clock.advance(INBOX_LIMITS.heldTtlMs + 1);
		inbox.sweep();
		expect(inbox.sends(K)[0]?.state).toBe("expired");
		// cancelled while the worker has it in hand: its next answer decides
		const m = inbox.enqueue(K, tmux({ kind: "prompt", text: "c" }));
		inbox.next(K, "tmux");
		inbox.mark(K, m.id, "held:busy");
		inbox.next(K, "tmux");
		inbox.cancel(K, m.id);
		expect(inbox.sends(K).find((s) => s.id === m.id)?.state).toBe("held");
		inbox.mark(K, m.id, "held:busy");
		expect(inbox.sends(K).find((s) => s.id === m.id)?.state).toBe("cancelled");
	});

	it("an unanswered tmux offer ends unconfirmed after the offer timeout", () => {
		const m = inbox.enqueue(K, tmux({ kind: "prompt", text: "x" }));
		inbox.next(K, "tmux");
		clock.advance(INBOX_LIMITS.offeredTimeoutMs);
		inbox.sweep();
		expect(inbox.sends(K).find((s) => s.id === m.id)?.state).toBe(
			"unconfirmed",
		);
	});

	it("a mod message says source mod", () => {
		expect(inbox.enqueue(K, prompt("x")).source).toBe("mod");
	});
});
