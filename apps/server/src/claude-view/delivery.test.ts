import { beforeEach, describe, expect, it } from "vitest";
import { DELIVERY, DeliveryWatcher } from "./delivery.js";
import type { ViewEvent } from "./types.js";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const at = "2026-01-01T00:00:00Z";
const user = (text: string): ViewEvent => ({
	id: "u",
	at,
	lane: "main",
	kind: "user-message",
	text,
	origin: "human",
	images: 0,
});
const enqueue = (text: string): ViewEvent => ({
	id: "q",
	at,
	lane: "main",
	kind: "queue",
	operation: "enqueue",
	text,
});
const local = (name: string): ViewEvent => ({
	id: "c",
	at,
	lane: "main",
	kind: "local-command",
	command: name,
	args: "",
});

let clock: number;
let watcher: DeliveryWatcher;
beforeEach(() => {
	clock = 1_000_000;
	watcher = new DeliveryWatcher(() => clock);
});

describe("DeliveryWatcher", () => {
	it("delivered once, by the user message", () => {
		watcher.add({ sendId: "s1", text: "hello", sessionId: A });
		expect(watcher.events(A, [enqueue("hello")])).toEqual([]);
		expect(watcher.events(A, [user("hello")])).toEqual([
			{ sendId: "s1", outcome: "delivered" },
		]);
		expect(watcher.events(A, [user("hello")])).toEqual([]);
		expect(watcher.size).toBe(0);
	});

	it("matches after Claude Code's own clean-up of the text", () => {
		watcher.add({ sendId: "s1", text: "a  \r\nb​", sessionId: A });
		expect(watcher.events(A, [user("a\nb")])).toEqual([
			{ sendId: "s1", outcome: "delivered" },
		]);
	});

	it("keeps the events of earlier calls: a queue record, then the user message", () => {
		watcher.add({ sendId: "s1", text: "hello", sessionId: A });
		watcher.events(A, [enqueue("hello")]);
		expect(watcher.events(A, [user("something else")])).toEqual([]);
		expect(watcher.events(A, [user("hello")])).toEqual([
			{ sendId: "s1", outcome: "delivered" },
		]);
	});

	it("unconfirmed after 15 s, and never again", () => {
		watcher.add({ sendId: "s1", text: "hello", sessionId: A });
		clock += DELIVERY.unconfirmedMs - 1;
		expect(watcher.tick()).toEqual([]);
		clock += 1;
		expect(watcher.tick()).toEqual([{ sendId: "s1", outcome: "unconfirmed" }]);
		expect(watcher.events(A, [user("hello")])).toEqual([]);
		expect(watcher.tick()).toEqual([]);
	});

	it("a slash command is delivered by its local-command", () => {
		watcher.add({ sendId: "s1", text: "/model sonnet", sessionId: A });
		expect(watcher.events(A, [local("compact")])).toEqual([]);
		expect(watcher.events(A, [local("model")])).toEqual([
			{ sendId: "s1", outcome: "delivered" },
		]);
	});

	it("events of another session do not count", () => {
		watcher.add({ sendId: "s1", text: "hello", sessionId: A });
		expect(watcher.events(B, [user("hello")])).toEqual([]);
		expect(watcher.size).toBe(1);
	});

	it("keeps at most 16 watches", () => {
		for (let i = 1; i <= DELIVERY.maxWatches; i++)
			expect(
				watcher.add({ sendId: `s${i}`, text: `t${i}`, sessionId: A }),
			).toEqual([]);
		expect(watcher.add({ sendId: "s17", text: "t17", sessionId: A })).toEqual([
			{ sendId: "s1", outcome: "unconfirmed" },
		]);
		expect(watcher.size).toBe(16);
	});

	it("a session switch confirms a /clear watch and ends the others unconfirmed", () => {
		watcher.add({ sendId: "clear", text: "/clear", sessionId: A });
		watcher.add({ sendId: "plain", text: "hello", sessionId: A });
		watcher.add({ sendId: "other", text: "hello", sessionId: B });
		expect(watcher.switched(A, B)).toEqual([
			{ sendId: "clear", outcome: "delivered" },
			{ sendId: "plain", outcome: "unconfirmed" },
		]);
		expect(watcher.size).toBe(1);
	});

	it("a cancelled watch ends without an update", () => {
		watcher.add({ sendId: "s1", text: "hello", sessionId: A });
		watcher.cancel("s1");
		watcher.cancel("nobody");
		expect(watcher.size).toBe(0);
		expect(watcher.events(A, [user("hello")])).toEqual([]);
		clock += DELIVERY.unconfirmedMs;
		expect(watcher.tick()).toEqual([]);
	});

	it("clear ends every watch unconfirmed", () => {
		watcher.add({ sendId: "s1", text: "a", sessionId: A });
		watcher.add({ sendId: "s2", text: "b", sessionId: A });
		expect(watcher.clear()).toEqual([
			{ sendId: "s1", outcome: "unconfirmed" },
			{ sendId: "s2", outcome: "unconfirmed" },
		]);
		expect(watcher.size).toBe(0);
	});
});
