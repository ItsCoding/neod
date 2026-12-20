import type { LaneMessage, ThreadItem } from "@neo/server";
import { describe, expect, it } from "vitest";
import { emptyLane, LANE_MAX_ITEMS, reduceLane } from "./lane-store";

const S = "11111111-1111-4111-8111-111111111111";
const item = (id: string, lane = "a1"): ThreadItem => ({
	id,
	at: "t",
	lane,
	kind: "assistant-text",
	messageId: "m",
	text: id,
});
const snapshot = (items: ThreadItem[], extra = {}): LaneMessage => ({
	type: "lane-snapshot",
	sessionId: S,
	agentId: "a1",
	items,
	todos: [],
	cutBefore: false,
	skipped: 0,
	...extra,
});
const patches = (
	list: LaneMessage extends infer M
		? M extends { patches: infer P }
			? P
			: never
		: never,
	agentId = "a1",
): LaneMessage => ({
	type: "lane-patches",
	sessionId: S,
	agentId,
	patches: list,
});

describe("reduceLane", () => {
	it("a snapshot replaces the rows", () => {
		const one = reduceLane(emptyLane("a1"), snapshot([item("x")]));
		expect(one).toMatchObject({ sessionId: S, closed: null });
		expect(
			reduceLane(one, snapshot([item("y")])).items.map((i) => i.id),
		).toEqual(["y"]);
	});

	it("keeps its own agent's items and dedupes", () => {
		const base = reduceLane(emptyLane("a1"), snapshot([item("x")]));
		expect(
			reduceLane(
				base,
				patches([{ op: "append", lane: "a2", item: item("z", "a2") }], "a2"),
			),
		).toBe(base);
		expect(
			reduceLane(base, {
				...(patches([]) as object),
				sessionId: "other",
			} as LaneMessage),
		).toBe(base);
		const twice = reduceLane(
			reduceLane(
				base,
				patches([{ op: "append", lane: "a1", item: item("n") }]),
			),
			patches([{ op: "append", lane: "a1", item: item("n") }]),
		);
		expect(twice.items.map((i) => i.id)).toEqual(["x", "n"]);
		// a patch of another lane inside the message is skipped
		expect(
			reduceLane(
				base,
				patches([{ op: "append", lane: "main", item: item("m", "main") }]),
			).items,
		).toHaveLength(1);
	});

	it("a patch merges into its row and a summary patch carries the todos of the lane", () => {
		const call = {
			...item("c"),
			kind: "tool-call",
			status: "running",
		} as unknown as ThreadItem;
		const base = reduceLane(emptyLane("a1"), snapshot([call]));
		const done = reduceLane(
			base,
			patches([
				{
					op: "patch",
					lane: "a1",
					id: "c",
					changes: { status: "done" } as never,
				},
				{
					op: "summary",
					changes: {
						todos: { a1: [{ content: "x", status: "pending" }] },
					} as never,
				},
			]),
		);
		expect((done.items[0] as { status: string }).status).toBe("done");
		expect(done.todos).toEqual([{ content: "x", status: "pending" }]);
	});

	it("a closed lane keeps its rows and says why", () => {
		const base = reduceLane(emptyLane("a1"), snapshot([item("x")]));
		const closed = reduceLane(base, {
			type: "lane-closed",
			sessionId: S,
			agentId: "a1",
			reason: "session-changed",
		});
		expect(closed.items).toHaveLength(1);
		expect(closed.closed).toBe("session-changed");
	});

	it("never holds more rows than the server's cap and says the beginning is cut", () => {
		const base = reduceLane(emptyLane("a1"), snapshot([]));
		const many = Array.from({ length: LANE_MAX_ITEMS + 5 }, (_, i) => ({
			op: "append" as const,
			lane: "a1",
			item: item(`i${i}`),
		}));
		const out = reduceLane(base, patches(many));
		expect(out.items).toHaveLength(LANE_MAX_ITEMS);
		expect(out.cutBefore).toBe(true);
	});
});
