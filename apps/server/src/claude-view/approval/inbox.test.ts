import { NeoError } from "@neo/shared";
import { describe, expect, it } from "vitest";
import type { ApprovalDisplay } from "./display.js";
import { FakeTime } from "./fake-time.js";
import {
	type Answer,
	type ApprovalConnection,
	ApprovalInbox,
	INBOX_LIMITS,
	type NewEntry,
} from "./inbox.js";
import type { HookRequest } from "./request.js";

const SESSION = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

class FakeConnection implements ApprovalConnection {
	replies: string[] = [];
	closed = false;
	accept = true;
	#onClose: (() => void)[] = [];
	reply(line: string): boolean {
		if (this.closed || !this.accept) return false;
		this.replies.push(line);
		return true;
	}
	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const cb of this.#onClose) cb();
	}
	onClose(cb: () => void): void {
		this.#onClose.push(cb);
	}
	/** The hook went away (Claude Code killed it, the forward dropped). */
	hangUp(): void {
		this.close();
	}
}

let counter = 0;
function entry(
	over: {
		target?: string;
		terminalId?: string;
		session?: string;
		toolUse?: string | null;
		id?: string;
		waitSeconds?: number;
		display?: ApprovalDisplay;
		connection?: FakeConnection;
	} = {},
): NewEntry & { connection: FakeConnection } {
	counter += 1;
	const connection = over.connection ?? new FakeConnection();
	const request: HookRequest = {
		id: over.id ?? `1766000000-${counter}-0123456789ab`,
		event: "PermissionRequest",
		session: over.session ?? SESSION,
		tool: "Bash",
		input: { command: "npm test" },
		suggestions: [],
	};
	if (over.toolUse !== null)
		request.toolUse = over.toolUse ?? `toolu_${counter}`;
	if (over.waitSeconds !== undefined) request.waitSeconds = over.waitSeconds;
	return {
		target: over.target ?? "host",
		terminalId: over.terminalId ?? "abcdefghij",
		request,
		kind: "tool",
		display: over.display ?? {
			type: "bash",
			command: { text: "npm test", hidden: 0, nonAscii: false },
			background: false,
		},
		classification: { class: "critical", reasons: ["bash"], readOnly: false },
		suggestions: [],
		connection,
	};
}

const answer = (over: Partial<Answer> = {}): Answer => ({
	verdict: "allow",
	always: "none",
	reply: '{"v":1}\n',
	deviceId: "d1",
	deviceLabel: "Phone",
	...over,
});

function setup() {
	const time = new FakeTime();
	const inbox = new ApprovalInbox({ clock: time.clock, timers: time.timers });
	const changes: string[] = [];
	inbox.onChange((terminalId) => changes.push(terminalId));
	return { time, inbox, changes };
}
const added = (
	inbox: ApprovalInbox,
	e: ReturnType<typeof entry>,
): { key: string } => {
	const result = inbox.add(e);
	if (!result.ok) throw new Error(`not added: ${result.reason}`);
	return result;
};

describe("ApprovalInbox", () => {
	it("the first answer wins and the second sees who answered", () => {
		const { inbox } = setup();
		const e = entry();
		added(inbox, e);
		expect(inbox.answer("host", e.request.id, answer(), () => {})).toEqual({
			ok: true,
		});
		expect(e.connection.replies).toEqual(['{"v":1}\n']);
		expect(e.connection.closed).toBe(true);
		expect(
			inbox.answer(
				"host",
				e.request.id,
				answer({ deviceLabel: "Laptop" }),
				() => {},
			),
		).toEqual({ ok: false, reason: "already-answered", by: "Phone" });
		expect(e.connection.replies).toHaveLength(1);
		const [view] = inbox.views("abcdefghij");
		expect(view).toMatchObject({
			state: "answered",
			answer: { verdict: "allow", always: "none", deviceLabel: "Phone" },
		});
	});

	it("an unknown request, or one of another target, is unknown", () => {
		const { inbox } = setup();
		const e = entry();
		added(inbox, e);
		expect(
			inbox.answer("host", "9-9-aaaaaaaaaaaa", answer(), () => {}),
		).toEqual({ ok: false, reason: "unknown" });
		expect(inbox.answer("vm1", e.request.id, answer(), () => {})).toEqual({
			ok: false,
			reason: "unknown",
		});
		expect(e.connection.replies).toEqual([]);
	});

	it("a tap after the connection closed is refused and writes nothing", () => {
		const { inbox } = setup();
		const e = entry();
		added(inbox, e);
		e.connection.hangUp();
		expect(inbox.views("abcdefghij")[0]).toMatchObject({
			state: "expired",
			endReason: "closed",
		});
		expect(inbox.answer("host", e.request.id, answer(), () => {})).toEqual({
			ok: false,
			reason: "expired",
			endReason: "closed",
		});
		expect(e.connection.replies).toEqual([]);
	});

	it("a missing confirmation leaves the request pending", () => {
		const { inbox } = setup();
		const e = entry();
		added(inbox, e);
		expect(() =>
			inbox.answer("host", e.request.id, answer(), () => {
				throw new NeoError("FORBIDDEN", "confirm first");
			}),
		).toThrow("confirm first");
		expect(inbox.views("abcdefghij")[0]?.state).toBe("pending");
		expect(e.connection.replies).toEqual([]);
		expect(inbox.answer("host", e.request.id, answer(), () => {})).toEqual({
			ok: true,
		});
	});

	it("the state check, the confirmation and the reply are one synchronous step", () => {
		const { inbox } = setup();
		const e = entry();
		added(inbox, e);
		const order: string[] = [];
		inbox.answer("host", e.request.id, answer(), () => {
			// the entry is still pending while the confirmation is spent, and the connection has not been written to
			order.push(
				`before:${inbox.views("abcdefghij")[0]?.state}:${e.connection.replies.length}`,
			);
		});
		order.push(
			`after:${inbox.views("abcdefghij")[0]?.state}:${e.connection.replies.length}`,
		);
		expect(order).toEqual(["before:pending:0", "after:answered:1"]);
	});

	it("an undeliverable reply ends the request as undelivered", () => {
		const { inbox } = setup();
		const e = entry();
		e.connection.accept = false;
		added(inbox, e);
		expect(inbox.answer("host", e.request.id, answer(), () => {})).toEqual({
			ok: false,
			reason: "undelivered",
		});
		expect(inbox.views("abcdefghij")[0]).toMatchObject({
			state: "expired",
			endReason: "undelivered",
		});
		expect(e.connection.closed).toBe(true);
	});

	it("expires at the deadline, capped at 900 s", () => {
		const { inbox, time } = setup();
		const e = entry({ waitSeconds: 5_000 });
		const received = time.now;
		added(inbox, e);
		expect(inbox.views("abcdefghij")[0]?.deadline).toBe(received + 900_000);
		time.advance(900_000 + INBOX_LIMITS.graceMs - 1);
		expect(inbox.views("abcdefghij")[0]?.state).toBe("pending");
		time.advance(2);
		expect(inbox.views("abcdefghij")[0]).toMatchObject({
			state: "expired",
			endReason: "timeout",
		});
		expect(e.connection.closed).toBe(true);
		const short = entry({ waitSeconds: 30 });
		added(inbox, short);
		expect(
			inbox.views("abcdefghij").find((v) => v.id === short.request.id)
				?.deadline,
		).toBe(time.now + 30_000);
	});

	it("caps pending requests per session and per target and refuses duplicates", () => {
		const { inbox } = setup();
		for (let i = 0; i < 4; i++) added(inbox, entry());
		expect(inbox.add(entry())).toEqual({ ok: false, reason: "full" });
		// another Claude session of the same terminal still has room
		added(inbox, entry({ session: OTHER }));
		const { inbox: b } = setup();
		for (let i = 0; i < 16; i++)
			added(
				b,
				entry({
					session: `${String(i).padStart(8, "0")}-1111-4111-8111-111111111111`,
					terminalId: `abcdefgh${String(i).padStart(2, "0")}`,
				}),
			);
		expect(b.add(entry({ session: OTHER, terminalId: "zzzzzzzzzz" }))).toEqual({
			ok: false,
			reason: "full",
		});
		// another target is its own
		added(
			b,
			entry({ target: "vm1", session: OTHER, terminalId: "zzzzzzzzzz" }),
		);

		const { inbox: c } = setup();
		const first = entry({ id: "1-1-aaaaaaaaaaaa", toolUse: "toolu_x" });
		added(c, first);
		expect(c.add(entry({ id: "1-1-aaaaaaaaaaaa" }))).toEqual({
			ok: false,
			reason: "duplicate",
		});
		expect(c.add(entry({ toolUse: "toolu_x" }))).toEqual({
			ok: false,
			reason: "duplicate-tool-use",
		});
		// once the first one ended, the same tool use may ask again
		first.connection.hangUp();
		added(c, entry({ toolUse: "toolu_x" }));
	});

	it("refuses a request that would not fit the watch message with the others", () => {
		const { inbox } = setup();
		const big = (): ApprovalDisplay => ({
			type: "write",
			path: { text: "/a", hidden: 0, nonAscii: false },
			content: { text: "x".repeat(110_000), hidden: 0, nonAscii: false },
		});
		for (let i = 0; i < 4; i++) {
			const r = inbox.add(entry({ display: big() }));
			if (i < 3) expect(r.ok).toBe(true);
			else expect(r).toEqual({ ok: false, reason: "full" });
		}
	});

	it("supersedes by tool use or by session and closes the hooks", () => {
		const { inbox } = setup();
		const a = entry({ toolUse: "toolu_a" });
		const b = entry({ toolUse: "toolu_b" });
		const other = entry({ session: OTHER, toolUse: "toolu_a" });
		for (const e of [a, b, other]) added(inbox, e);
		expect(
			inbox.supersede(
				"host",
				SESSION,
				{ toolUse: "toolu_a" },
				"answered-elsewhere",
			),
		).toBe(1);
		const states = () =>
			inbox.views("abcdefghij").map((v) => [v.toolUse, v.state, v.endReason]);
		expect(states()).toEqual([
			["toolu_a", "superseded", "answered-elsewhere"],
			["toolu_b", "pending", undefined],
			["toolu_a", "pending", undefined],
		]);
		expect(a.connection.closed).toBe(true);
		expect(b.connection.closed).toBe(false);
		expect(inbox.answer("host", a.request.id, answer(), () => {})).toEqual({
			ok: false,
			reason: "superseded",
			endReason: "answered-elsewhere",
		});
		expect(inbox.supersede("host", SESSION, "all", "interrupted")).toBe(1);
		expect(b.connection.closed).toBe(true);
		expect(other.connection.closed).toBe(false);
		expect(inbox.supersede("vm1", OTHER, "all", "interrupted")).toBe(0);
	});

	it("says whether a Claude session of a target has a pending request", () => {
		const { inbox } = setup();
		const a = entry({ toolUse: "toolu_a" });
		added(inbox, a);
		expect(inbox.hasPending("host", SESSION)).toBe(true);
		expect(inbox.hasPending("host", OTHER)).toBe(false);
		expect(inbox.hasPending("vm1", SESSION)).toBe(false);
		inbox.supersede("host", SESSION, "all", "interrupted");
		expect(inbox.hasPending("host", SESSION)).toBe(false);
	});

	it("endTerminal supersedes every pending request of the session", () => {
		const { inbox } = setup();
		const a = entry();
		const b = entry({ terminalId: "klmnopqrst" });
		added(inbox, a);
		added(inbox, b);
		inbox.endTerminal("abcdefghij", "disarmed");
		expect(inbox.views("abcdefghij")[0]).toMatchObject({
			state: "superseded",
			endReason: "disarmed",
		});
		expect(a.connection.closed).toBe(true);
		expect(b.connection.closed).toBe(false);
	});

	it("keeps ended requests ten minutes, at most eight", () => {
		const { inbox, time } = setup();
		const old = entry();
		added(inbox, old);
		old.connection.hangUp();
		time.advance(INBOX_LIMITS.keepEndedMs - 1);
		expect(inbox.views("abcdefghij")).toHaveLength(1);
		time.advance(2);
		expect(inbox.views("abcdefghij")).toHaveLength(0);
		expect(inbox.entry("host", old.request.id)).toBeUndefined();

		for (let i = 0; i < 12; i++) {
			const e = entry({ toolUse: null });
			added(inbox, e);
			e.connection.hangUp();
			time.advance(10);
		}
		expect(inbox.views("abcdefghij")).toHaveLength(INBOX_LIMITS.keepEnded);
	});

	it("remembers the last 200 tool uses answered through neo", () => {
		const { inbox } = setup();
		for (let i = 0; i < 210; i++) {
			const e = entry({ toolUse: `toolu_${i}` });
			added(inbox, e);
			inbox.answer("host", e.request.id, answer(), () => {});
		}
		const list = inbox.answeredToolUses("abcdefghij");
		expect(list).toHaveLength(200);
		expect(list.at(-1)).toBe("toolu_209");
		expect(list[0]).toBe("toolu_10");
		// a denial is answered in neo too
		const denied = entry({ toolUse: "toolu_denied" });
		added(inbox, denied);
		inbox.answer(
			"host",
			denied.request.id,
			answer({ verdict: "deny" }),
			() => {},
		);
		expect(inbox.answeredToolUses("abcdefghij")).toContain("toolu_denied");
	});

	it("notifies a change on add, answer and end", () => {
		const { inbox, changes } = setup();
		const e = entry();
		added(inbox, e);
		inbox.answer("host", e.request.id, answer(), () => {});
		expect(changes).toEqual(["abcdefghij", "abcdefghij"]);
		const f = entry();
		added(inbox, f);
		f.connection.hangUp();
		expect(changes).toHaveLength(4);
	});

	it("stop supersedes every pending request and closes the connections", () => {
		const { inbox } = setup();
		const a = entry();
		added(inbox, a);
		inbox.stop();
		expect(a.connection.closed).toBe(true);
		expect(inbox.views("abcdefghij")[0]).toMatchObject({
			state: "superseded",
			endReason: "shutdown",
		});
	});

	it("the view never carries the connection or the reply line", () => {
		const { inbox } = setup();
		const e = entry();
		added(inbox, e);
		inbox.answer(
			"host",
			e.request.id,
			answer({ reply: "SECRET-REPLY\n" }),
			() => {},
		);
		const json = JSON.stringify(inbox.views("abcdefghij"));
		expect(json).not.toContain("SECRET-REPLY");
		expect(json).not.toContain("connection");
		expect(json).not.toContain("d1");
	});
});
