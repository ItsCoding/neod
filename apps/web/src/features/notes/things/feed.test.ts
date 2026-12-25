import type { NotesThing, NotesThingRef } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createThingFeed } from "./feed";

const machine: NotesThingRef = { kind: "machine", id: "m1" };
const stack: NotesThingRef = { kind: "stack", id: "s1" };
const answer = (ref: NotesThingRef, word = "Running"): NotesThing => ({
	...ref,
	name: ref.id,
	state: "running",
	word,
	href: null,
});

let asked: NotesThingRef[][];
let word = "Running";
let fail = false;
const api = {
	status: async ({ refs }: { refs: NotesThingRef[] }) => {
		asked.push(refs);
		if (fail) throw new Error("no");
		return { things: refs.map((r) => answer(r, word)) };
	},
};
const make = () => createThingFeed(api, () => Date.now());

beforeEach(() => {
	vi.useFakeTimers();
	asked = [];
	word = "Running";
	fail = false;
});
afterEach(() => {
	vi.useRealTimers();
});

const soon = () => vi.advanceTimersByTimeAsync(100);

describe("the feed of neod's things", () => {
	it("asks once for all that is watched, each thing once, and again every 12 seconds", async () => {
		const feed = make();
		feed.setActive(true);
		feed.watch(machine);
		feed.watch(stack);
		feed.watch(machine);
		await soon();
		expect(asked).toEqual([[machine, stack]]);
		expect(feed.get(machine)?.word).toBe("Running");
		word = "Stopped";
		await vi.advanceTimersByTimeAsync(11_000);
		expect(asked).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(asked).toHaveLength(2);
		expect(feed.get(stack)?.word).toBe("Stopped");
	});

	it("asks only for what is new in between", async () => {
		const feed = make();
		feed.setActive(true);
		feed.watch(machine);
		await soon();
		feed.watch(stack);
		await soon();
		expect(asked[1]).toEqual([stack]);
		// known already
		feed.watch(machine);
		await soon();
		expect(asked).toHaveLength(2);
	});

	it("asks nothing while not active, keeps what it knows and how old it is", async () => {
		const feed = make();
		feed.setActive(true);
		const off = feed.watch(machine);
		await soon();
		const at = feed.at();
		expect(at).not.toBeNull();
		feed.setActive(false);
		await vi.advanceTimersByTimeAsync(60_000);
		feed.watch(stack);
		await soon();
		expect(asked).toHaveLength(1);
		expect(feed.get(machine)?.word).toBe("Running");
		expect(feed.at()).toBe(at);
		feed.setActive(true);
		await soon();
		expect(asked).toHaveLength(2);
		off();
	});

	it("stops when nothing is watched, and says when the last read failed", async () => {
		const feed = make();
		feed.setActive(true);
		const off = feed.watch(machine);
		await soon();
		expect(feed.failed()).toBe(false);
		fail = true;
		await vi.advanceTimersByTimeAsync(12_000);
		expect(feed.failed()).toBe(true);
		expect(feed.get(machine)?.word).toBe("Running");
		off();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(asked).toHaveLength(2);
	});

	it("splits more than 100 things into several requests", async () => {
		const feed = make();
		feed.setActive(true);
		for (let i = 0; i < 130; i++)
			feed.watch({ kind: "container", id: `c${i}` });
		await soon();
		expect(asked.map((a) => a.length)).toEqual([100, 30]);
	});
});

it("cuts long ids into requests an address can hold", async () => {
	vi.useFakeTimers();
	const sizes: number[] = [];
	const status = vi.fn(async ({ refs }: { refs: { id: string }[] }) => {
		sizes.push(encodeURIComponent(JSON.stringify({ refs })).length);
		return { things: refs.map((ref) => ({ kind: "machine", ...ref })) };
	});
	const feed = createThingFeed({ status } as never, () => 0);
	for (let i = 0; i < 100; i++)
		feed.watch({ kind: "machine", id: `${i}-${"é".repeat(190)}` });
	feed.setActive(true);
	await vi.advanceTimersByTimeAsync(100);
	expect(Math.max(...sizes)).toBeLessThan(8000);
	expect(
		status.mock.calls.reduce((n, [input]) => n + input.refs.length, 0),
	).toBe(100);
	feed.setActive(false);
	vi.useRealTimers();
});
