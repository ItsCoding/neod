import type { HelperClient } from "@neo/host";
import {
	type BoxView,
	type JournalPage,
	type JournalReadArgs,
	NeoError,
} from "@neo/shared";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { JournalReader } from "./journal.js";

const TWO = "box-0f0f0f0f";
const ASK: JournalReadArgs = { source: "all", priority: 7, limit: 50 };
const PAGE: JournalPage = {
	entries: [],
	more: false,
	stopped: null,
	lookedTo: null,
	older: null,
	newer: null,
	own: 0,
};

beforeEach(() => void vi.useFakeTimers({ now: 1_798_522_320_000 }));
afterEach(() => void vi.useRealTimers());

function rig(link: BoxView["link"] = "online", update?: BoxView["update"]) {
	const state = {
		begun: [] as number[],
		active: 0,
		most: 0,
		takes: 100,
		page: PAGE,
		error: null as Error | null,
		ended: 0,
	};
	const reader = new JournalReader({
		boxes: () => [{ id: TWO, name: "box-2", link, update } as BoxView],
		helper: () =>
			({
				call: async (
					_op: string,
					_args: unknown,
					opts?: { signal?: AbortSignal },
				) => {
					state.begun.push(Date.now());
					state.active += 1;
					state.most = Math.max(state.most, state.active);
					// as the root helper: told to stop, it ends journalctl and answers that it gave up
					const given = await new Promise<boolean>((done) => {
						setTimeout(() => done(false), state.takes);
						opts?.signal?.addEventListener("abort", () =>
							setTimeout(() => done(true), 10),
						);
					});
					state.active -= 1;
					if (given) {
						state.ended += 1;
						throw new NeoError("UNAVAILABLE", "The request was given up");
					}
					if (state.error) throw state.error;
					return state.page;
				},
			}) as unknown as HelperClient,
	});
	return { state, reader };
}

test("open pages that follow the same log share a reading", async () => {
	const { state, reader } = rig();
	const three = [1, 2, 3].map(() => reader.read("local", ASK));
	// the same question in another order
	three.push(reader.read("local", { limit: 50, source: "all", priority: 7 }));
	await vi.advanceTimersByTimeAsync(200);
	await Promise.all(three);
	await reader.read("local", ASK);
	expect(state.begun).toHaveLength(1);
	// a later look is a new one, and so is another computer
	await vi.advanceTimersByTimeAsync(1100);
	void reader.read("local", ASK);
	void reader.read(TWO, ASK);
	await vi.advanceTimersByTimeAsync(200);
	expect(state.begun).toHaveLength(3);
});

test("different questions wait for their turn: two at once, fewer than five a second", async () => {
	const { state, reader } = rig();
	state.takes = 1000;
	const all = Array.from({ length: 6 }, (_, i) =>
		reader.read("local", { ...ASK, limit: i + 1 }),
	);
	await vi.advanceTimersByTimeAsync(10_000);
	await Promise.all(all);
	expect(state.most).toBe(2);
	const gaps = state.begun.slice(1).map((at, i) => at - (state.begun[i] ?? 0));
	expect(Math.min(...gaps)).toBeGreaterThanOrEqual(200);
});

test("too many are refused instead of piling up", async () => {
	const { reader, state } = rig();
	state.takes = 60_000;
	const asked = Array.from({ length: 30 }, (_, i) =>
		reader.read("local", { ...ASK, limit: i + 1 }).then(
			() => "read",
			(error: NeoError) => error.code,
		),
	);
	await vi.advanceTimersByTimeAsync(10);
	expect(await Promise.race([asked[29], "waits"])).toBe("UNAVAILABLE");
	await vi.advanceTimersByTimeAsync(1_000_000);
	expect((await Promise.all(asked)).filter((x) => x === "read").length).toBe(
		13,
	);
});

test("a failure is given to all who asked and not kept", async () => {
	const { state, reader } = rig();
	state.error = new NeoError("UNAVAILABLE", "The log cannot be read");
	const both = Promise.allSettled([
		reader.read("local", ASK),
		reader.read("local", ASK),
	]);
	await vi.advanceTimersByTimeAsync(200);
	expect((await both).map((r) => r.status)).toEqual(["rejected", "rejected"]);
	state.error = null;
	const again = reader.read("local", ASK);
	await vi.advanceTimersByTimeAsync(500);
	await expect(again).resolves.toMatchObject({ entries: [] });
	expect(state.begun).toHaveLength(2);
});

test("readings nobody waits for any more end, and the wanted one is not held up", async () => {
	const { state, reader } = rig();
	state.takes = 17_000;
	const given: string[] = [];
	const left = Array.from({ length: 5 }, (_, i) => {
		const stop = new AbortController();
		reader
			.read("local", { ...ASK, limit: i + 1 }, stop.signal)
			.catch((error: Error) => given.push(error.message));
		return stop;
	});
	await vi.advanceTimersByTimeAsync(1000);
	expect(state.active).toBe(2);
	for (const stop of left) stop.abort();
	const wanted = reader.read("local", { ...ASK, limit: 50 });
	await vi.advanceTimersByTimeAsync(300);
	// two were told to stop, three never began
	expect(state.ended).toBe(2);
	expect(state.begun).toHaveLength(3);
	expect(given).toHaveLength(5);
	await vi.advanceTimersByTimeAsync(17_000);
	expect(await wanted).toEqual(PAGE);
	expect(state.active).toBe(0);
});

test("a shared reading goes on while one page still waits, and is not handed out once it was stopped", async () => {
	const { state, reader } = rig();
	const [one, two] = [new AbortController(), new AbortController()];
	const first = reader.read("local", ASK, one.signal);
	const second = reader.read("local", ASK, two.signal);
	first.catch(() => {});
	await vi.advanceTimersByTimeAsync(20);
	one.abort();
	await expect(first).rejects.toThrow("given up");
	await vi.advanceTimersByTimeAsync(100);
	expect(await second).toEqual(PAGE);
	expect(state.ended).toBe(0);

	await vi.advanceTimersByTimeAsync(1100);
	const again = new AbortController();
	reader.read("local", ASK, again.signal).catch(() => {});
	await vi.advanceTimersByTimeAsync(20);
	again.abort();
	const anew = reader.read("local", ASK);
	await vi.advanceTimersByTimeAsync(400);
	expect(await anew).toEqual(PAGE);
	expect(state.ended).toBe(1);
});

test("a page that is gone already asks for nothing", async () => {
	const { state, reader } = rig();
	const stop = new AbortController();
	stop.abort();
	await expect(reader.read("local", ASK, stop.signal)).rejects.toThrow(
		"given up",
	);
	await vi.advanceTimersByTimeAsync(300);
	expect(state.begun).toEqual([]);
});

test("a box that is away or being updated is said by name, and not asked", async () => {
	for (const [link, text] of [
		["offline", "box-2 does not answer, so its log cannot be read."],
		["refused", "box-2 does not answer, so its log cannot be read."],
		["mismatch", "box-2 is being updated, so its log cannot be read now."],
	] as const) {
		const { state, reader } = rig(link);
		await expect(reader.read(TWO, ASK)).rejects.toThrow(text);
		await expect(reader.boots(TWO)).rejects.toThrow(text);
		expect(state.begun).toEqual([]);
	}
	const failed = rig("mismatch", { step: "failed", message: null });
	await expect(failed.reader.read(TWO, ASK)).rejects.toThrow(
		"box-2 runs another release of neod and could not be updated, so its log cannot be read now.",
	);
	await expect(rig().reader.read("box-00000000", ASK)).rejects.toMatchObject({
		code: "NOT_FOUND",
	});
});

test("what a box sends is shown as text on one line", async () => {
	const { state, reader } = rig();
	state.page = {
		...PAGE,
		entries: [
			{
				cursor: "",
				at: 1,
				priority: 6,
				unit: "a\u0007.service",
				identifier: null,
				pid: null,
				boot: "b".repeat(32),
				message: "one\ntwo\u001b[31m\u202ethree",
				hidden: 0,
				cut: 0,
			},
		],
	};
	const page = reader.read(TWO, ASK);
	await vi.advanceTimersByTimeAsync(200);
	expect((await page).entries[0]).toMatchObject({
		unit: "a .service",
		message: "one twothree",
	});
});
