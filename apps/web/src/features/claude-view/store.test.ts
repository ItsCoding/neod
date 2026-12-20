import type {
	HistoryPage,
	LiveStatus,
	SendView,
	SnapshotMessage,
	ThreadItem,
	ToolCallItem,
	ViewMessage,
} from "@neo/server";
import { describe, expect, it } from "vitest";
import {
	atCap,
	EMPTY_VIEW,
	mergeOlder,
	PREVIOUS_MAX_ITEMS,
	reduceView,
	THREAD_MAX_ITEMS,
	type ViewState,
} from "./store";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const status: LiveStatus = {
	state: "idle",
	newerThanTested: false,
	ambiguous: false,
	sender: { kind: "none" },
};
const summary = {
	turn: "idle",
	queued: [],
	todos: {},
	usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, messages: 0 },
	contextTokens: 0,
	agents: {},
} as const;

const user = (id: string, text = id, lane = "main"): ThreadItem => ({
	id,
	at: "t",
	lane,
	kind: "user-message",
	text,
	origin: "human",
	images: 0,
});
const text = (id: string, lane = "main"): ThreadItem => ({
	id,
	at: "t",
	lane,
	kind: "assistant-text",
	messageId: "m",
	text: id,
});
const call = (
	id: string,
	status: ToolCallItem["status"] = "running",
	extra: Partial<ToolCallItem> = {},
): ToolCallItem => ({
	id,
	at: "t",
	lane: "main",
	kind: "tool-call",
	messageId: "m",
	name: "Bash",
	input: { command: "ls" },
	status,
	...extra,
});
const orphan = (id: string, st: ToolCallItem["status"]): ToolCallItem =>
	call(id, st, {
		name: "",
		input: null,
		orphan: true,
		result: {
			at: "t",
			text: "out",
			isError: false,
			truncated: false,
			images: 0,
		},
	});

const snap = (
	sessionId: string | null,
	items: ThreadItem[],
	extra: Partial<SnapshotMessage> = {},
): ViewMessage => ({
	type: "snapshot",
	sessionId,
	status,
	summary: summary as unknown as SnapshotMessage["summary"],
	items,
	olderCursor: null,
	skipped: 0,
	crew: { team: null, tasks: [], needs: [] },
	...extra,
});

describe("reduceView", () => {
	it("a second snapshot of the same session replaces the items, never doubles them", () => {
		const once = reduceView(EMPTY_VIEW, snap(A, [user("u1"), text("t1")]));
		const twice = reduceView(once, snap(A, [user("u1"), text("t1")]));
		expect(twice.items).toHaveLength(2);
		expect(twice.previous).toBeNull();
	});

	it("a new snapshot of the same session keeps the older pages the owner loaded", () => {
		let state = reduceView(
			EMPTY_VIEW,
			snap(A, [user("u3"), text("t3")], { olderCursor: "f:300" }),
		);
		state = mergeOlder(state, {
			sessionId: A,
			items: [user("u1"), text("t1"), user("u2"), text("t2")],
			cursor: "f:100",
			omitted: 0,
		});
		expect(state.items.map((i) => i.id)).toEqual([
			"u1",
			"t1",
			"u2",
			"t2",
			"u3",
			"t3",
		]);
		// the chat is shown again: the snapshot has grown at the end and starts where the first one did
		const again = reduceView(
			state,
			snap(A, [user("u3"), text("t3"), user("u4")], { olderCursor: "f:300" }),
		);
		expect(again.items.map((i) => i.id)).toEqual([
			"u1",
			"t1",
			"u2",
			"t2",
			"u3",
			"t3",
			"u4",
		]);
		expect(again.olderCursor).toBe("f:100");
		// a snapshot that does not start inside what is held replaces it
		const moved = reduceView(
			state,
			snap(A, [user("x1"), user("x2")], { olderCursor: "f:900" }),
		);
		expect(moved.items.map((i) => i.id)).toEqual(["x1", "x2"]);
		expect(moved.olderCursor).toBe("f:900");
	});

	it("a snapshot of a new session keeps the old thread as previous", () => {
		const a = reduceView(EMPTY_VIEW, snap(A, [user("u1"), text("t1")]));
		const b = reduceView(a, snap(B, [user("u2")]));
		expect(b.sessionId).toBe(B);
		expect(b.items.map((i) => i.id)).toEqual(["u2"]);
		expect(b.previous).toMatchObject({ sessionId: A });
		expect(b.previous?.items.map((i) => i.id)).toEqual(["u1", "t1"]);
	});

	it("keeps only the last PREVIOUS_MAX_ITEMS items of the old thread", () => {
		const many = Array.from({ length: PREVIOUS_MAX_ITEMS + 50 }, (_, i) =>
			user(`u${i}`),
		);
		const b = reduceView(reduceView(EMPTY_VIEW, snap(A, many)), snap(B, []));
		expect(b.previous?.items).toHaveLength(PREVIOUS_MAX_ITEMS);
		expect(b.previous?.items.at(-1)?.id).toBe(`u${PREVIOUS_MAX_ITEMS + 49}`);
	});

	it("does not make a previous thread out of an empty one", () => {
		const a = reduceView(EMPTY_VIEW, snap(A, []));
		expect(reduceView(a, snap(B, [user("u")])).previous).toBeNull();
	});

	it("applies append, patch, summary and reset, and ignores other lanes and other sessions", () => {
		let s = reduceView(EMPTY_VIEW, snap(A, [user("u1"), call("toolu_1")]));
		s = reduceView(s, {
			type: "patches",
			sessionId: A,
			patches: [{ op: "append", lane: "main", item: text("t1") }],
		});
		expect(s.items.map((i) => i.id)).toEqual(["u1", "toolu_1", "t1"]);
		// a known id is not added twice
		s = reduceView(s, {
			type: "patches",
			sessionId: A,
			patches: [{ op: "append", lane: "main", item: text("t1") }],
		});
		expect(s.items).toHaveLength(3);
		// another lane is ignored
		const before = s;
		s = reduceView(s, {
			type: "patches",
			sessionId: A,
			patches: [
				{ op: "append", lane: "agent1", item: text("x", "agent1") },
				{
					op: "patch",
					lane: "agent1",
					id: "toolu_1",
					changes: { status: "error" },
				},
			],
		});
		expect(s.items).toEqual(before.items);
		// a patch merges into the item
		s = reduceView(s, {
			type: "patches",
			sessionId: A,
			patches: [
				{
					op: "patch",
					lane: "main",
					id: "toolu_1",
					changes: { status: "done" },
				},
			],
		});
		expect(s.items[1]).toMatchObject({
			id: "toolu_1",
			status: "done",
			name: "Bash",
		});
		// the summary merges shallowly
		s = reduceView(s, {
			type: "patches",
			sessionId: A,
			patches: [{ op: "summary", changes: { turn: "working" } }],
		});
		expect(s.summary).toMatchObject({ turn: "working", queued: [] });
		// patches of another session change nothing (the same object)
		const same = reduceView(s, {
			type: "patches",
			sessionId: B,
			patches: [{ op: "append", lane: "main", item: text("zz") }],
		});
		expect(same).toBe(s);
		// reset empties
		s = reduceView(s, {
			type: "patches",
			sessionId: A,
			patches: [{ op: "reset" }],
		});
		expect(s.items).toEqual([]);
		expect(s.summary).toBeNull();
	});

	it("does not change the input state", () => {
		const s = reduceView(EMPTY_VIEW, snap(A, [call("toolu_1")]));
		const frozen = JSON.stringify(s);
		reduceView(s, {
			type: "patches",
			sessionId: A,
			patches: [
				{
					op: "patch",
					lane: "main",
					id: "toolu_1",
					changes: { status: "done" },
				},
				{ op: "append", lane: "main", item: text("t") },
			],
		});
		expect(JSON.stringify(s)).toBe(frozen);
	});

	it("takes a status message", () => {
		const s = reduceView(reduceView(EMPTY_VIEW, snap(A, [])), {
			type: "status",
			status: { ...status, state: "unreachable" },
		});
		expect(s.status?.state).toBe("unreachable");
	});

	it("keeps only main-lane items of a snapshot", () => {
		const s = reduceView(
			EMPTY_VIEW,
			snap(A, [user("u1"), text("x", "agent1")]),
		);
		expect(s.items.map((i) => i.id)).toEqual(["u1"]);
	});
});

const run = (from: number, to: number): ThreadItem[] =>
	Array.from({ length: to - from }, (_, i) => text(`i${from + i}`));
const append = (items: ThreadItem[]): ViewMessage => ({
	type: "patches",
	sessionId: A,
	patches: items.map((item) => ({ op: "append", lane: "main", item })),
});

describe("the bounded thread", () => {
	it("trims the oldest items past THREAD_MAX_ITEMS and pages them back", () => {
		const start = reduceView(EMPTY_VIEW, snap(A, run(0, 2_990)));
		const full = reduceView(start, append(run(2_990, 3_100)));
		expect(full.items).toHaveLength(THREAD_MAX_ITEMS);
		expect(full.items[0]?.id).toBe("i100");
		expect(full.items.at(-1)?.id).toBe("i3099");
		expect(full.olderCursor).toBe("m:i100");
		expect(atCap(full)).toBe(true);
	});

	it("keeps the cursor it had while nothing was dropped", () => {
		const start = reduceView(
			EMPTY_VIEW,
			snap(A, run(0, 10), { olderCursor: "f:5" }),
		);
		const next = reduceView(start, append(run(10, 12)));
		expect(next.olderCursor).toBe("f:5");
		expect(atCap(next)).toBe(false);
	});

	it("an older page never grows the thread past the cap", () => {
		const state = reduceView(
			EMPTY_VIEW,
			snap(A, run(1_000, 3_950), { olderCursor: "m:i1000" }),
		);
		expect(state.items).toHaveLength(2_950);
		const merged = mergeOlder(state, {
			sessionId: A,
			items: run(800, 1_000),
			cursor: "f:100",
			omitted: 0,
		});
		expect(merged.items).toHaveLength(THREAD_MAX_ITEMS);
		expect(merged.items[0]?.id).toBe("i950");
		expect(merged.olderCursor).toBe("m:i950");
		// at the cap a page changes nothing
		expect(
			mergeOlder(merged, {
				sessionId: A,
				items: run(700, 800),
				cursor: null,
				omitted: 0,
			}),
		).toBe(merged);
	});

	it("an older page that fits sets the cursor of the page", () => {
		const state = reduceView(
			EMPTY_VIEW,
			snap(A, run(100, 200), { olderCursor: "m:i100" }),
		);
		const merged = mergeOlder(state, {
			sessionId: A,
			items: run(0, 100),
			cursor: "f:0",
			omitted: 0,
		});
		expect(merged.items).toHaveLength(200);
		expect(merged.olderCursor).toBe("f:0");
	});

	it("a same-session snapshot keeps a joining paged prefix and replaces on an unknown start", () => {
		const paged = reduceView(
			EMPTY_VIEW,
			snap(A, run(10, 15), { olderCursor: "m:i10" }),
		);
		const withPrefix = mergeOlder(paged, {
			sessionId: A,
			items: run(0, 10),
			cursor: "f:50",
			omitted: 0,
		});
		const joined = reduceView(
			withPrefix,
			snap(A, run(10, 17), { olderCursor: "m:i10" }),
		);
		expect(joined.items.map((i) => i.id)).toEqual(run(0, 17).map((i) => i.id));
		expect(joined.olderCursor).toBe("f:50");
		const replaced = reduceView(
			withPrefix,
			snap(A, run(500, 502), { olderCursor: "f:9" }),
		);
		expect(replaced.items).toHaveLength(2);
		expect(replaced.olderCursor).toBe("f:9");
	});
});

describe("mergeOlder", () => {
	const live = (
		items: ThreadItem[],
		cursor: string | null = "f:100",
	): ViewState =>
		reduceView(EMPTY_VIEW, snap(A, items, { olderCursor: cursor }));

	it("an older page completes an orphan in place and never doubles a known id", () => {
		const state = live([orphan("toolu_1", "done"), text("t9")]);
		const page: HistoryPage = {
			sessionId: A,
			items: [call("toolu_1", "running"), text("t0")],
			cursor: null,
			omitted: 0,
		};
		const merged = mergeOlder(state, page);
		expect(merged.items.map((i) => i.id)).toEqual(["toolu_1", "t0", "t9"]);
		expect(merged.items[0]).toMatchObject({
			name: "Bash",
			status: "done",
			result: expect.anything(),
		});
		expect((merged.items[0] as ToolCallItem).orphan).toBeUndefined();
		expect(merged.olderCursor).toBeNull();
	});

	it("drops page items it already has and prepends the rest", () => {
		const state = live([text("t5"), text("t6")]);
		const merged = mergeOlder(state, {
			sessionId: A,
			items: [text("t3"), text("t4"), text("t5")],
			cursor: "f:50",
			omitted: 0,
		});
		expect(merged.items.map((i) => i.id)).toEqual(["t3", "t4", "t5", "t6"]);
		expect(merged.olderCursor).toBe("f:50");
	});

	it("ignores a page of another session", () => {
		const state = live([text("t5")]);
		expect(
			mergeOlder(state, {
				sessionId: B,
				items: [text("x")],
				cursor: null,
				omitted: 0,
			}),
		).toBe(state);
	});
});

describe("the sends of a session", () => {
	const sendView = (
		id: string,
		state: SendView["state"] = "queued",
	): SendView => ({
		id,
		kind: "prompt",
		source: "mod",
		state,
		preview: id,
		queuedAt: 1,
	});

	it("replaces the sends with each sends message and forgets them on another session's snapshot", () => {
		let state = reduceView(EMPTY_VIEW, snap(A, [user("u1")]));
		expect(state.sends).toEqual([]);
		state = reduceView(state, {
			type: "sends",
			sessionId: A,
			sends: [sendView("s_1")],
		});
		expect(state.sends.map((s) => s.id)).toEqual(["s_1"]);
		state = reduceView(state, {
			type: "sends",
			sessionId: A,
			sends: [sendView("s_1", "submitted"), sendView("s_2")],
		});
		expect(state.sends.map((s) => s.state)).toEqual(["submitted", "queued"]);
		// the same session's snapshot (a re-subscribe) keeps them until the next sends message
		expect(reduceView(state, snap(A, [user("u1")])).sends).toHaveLength(2);
		// a /clear: another session's snapshot forgets them
		expect(reduceView(state, snap(B, [user("u2")])).sends).toEqual([]);
	});

	it("sends of a session the thread is not on yet wait for its snapshot", () => {
		let state = reduceView(EMPTY_VIEW, snap(A, [user("u1")]));
		state = reduceView(state, {
			type: "sends",
			sessionId: B,
			sends: [sendView("s_b")],
		});
		expect(state.sends).toEqual([]);
		state = reduceView(state, snap(B, [user("u2")]));
		expect(state.sends.map((s) => s.id)).toEqual(["s_b"]);
		expect(state.strays).toBeNull();
		// ... and a snapshot of a third session does not inherit them
		const third = reduceView(
			reduceView(state, { type: "sends", sessionId: B, sends: [] }),
			snap(A, []),
		);
		expect(third.sends).toEqual([]);
	});
});

describe("the crew", () => {
	const crew = {
		team: { name: "session-aaaaaaaa", members: [] },
		tasks: [],
		needs: [],
	};
	const other = { team: null, tasks: [], needs: [] };

	it("takes the crew from the snapshot and from crew messages of its session", () => {
		const first = reduceView(EMPTY_VIEW, snap(A, [], { crew }));
		expect(first.crew).toBe(crew);
		const next = reduceView(first, {
			type: "crew",
			sessionId: A,
			crew: other,
		});
		expect(next.crew).toBe(other);
		// a crew message of another session changes nothing
		const same = reduceView(next, { type: "crew", sessionId: B, crew });
		expect(same).toBe(next);
		// a snapshot of another session takes its own crew
		expect(reduceView(next, snap(B, [], { crew })).crew).toBe(crew);
	});

	it("a reset patch clears the crew", () => {
		const first = reduceView(EMPTY_VIEW, snap(A, [], { crew }));
		const reset = reduceView(first, {
			type: "patches",
			sessionId: A,
			patches: [{ op: "reset" }],
		});
		expect(reset.crew).toBeNull();
	});
});

describe("skipped", () => {
	it("takes skipped from a status message", () => {
		const base = reduceView(EMPTY_VIEW, snap(A, [user("u1")]));
		const next = reduceView(base, { type: "status", status, skipped: 3 });
		expect(next.skipped).toBe(3);
		expect(reduceView(next, { type: "status", status }).skipped).toBe(3);
	});
});
