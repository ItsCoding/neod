import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { watchOverlay } from "./overlay-watch.js";

const GIB = 2 ** 30;

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

function watch(state: { free: number | Error; overlay: number }) {
	const low: { free: number; overlay: number }[] = [];
	const logged: string[] = [];
	const handle = watchOverlay({
		freeBytes: async () => {
			if (state.free instanceof Error) throw state.free;
			return state.free;
		},
		overlayBytes: async () => state.overlay,
		floorBytes: GIB,
		everyMs: 15_000,
		onLow: (s) => low.push(s),
		log: (line) => logged.push(line),
	});
	return { handle, low, logged };
}

describe("watchOverlay", () => {
	test("says it once, when the free room is less than the floor plus what the layers take", async () => {
		const state = { free: 3 * GIB, overlay: 2 * GIB };
		const w = watch(state);
		await vi.advanceTimersByTimeAsync(45_000);
		// exactly floor + layers is still enough
		expect(w.low).toEqual([]);
		state.free = 3 * GIB - 1;
		await vi.advanceTimersByTimeAsync(15_000);
		expect(w.low).toEqual([{ free: 3 * GIB - 1, overlay: 2 * GIB }]);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(w.low).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	// at 15 s a guest that writes 70 MB/s passes the floor between two looks
	test("looks every 3 s once the free room is below four times what stops it", async () => {
		const state = { free: 12 * GIB, overlay: 2 * GIB };
		const w = watch(state);
		await vi.advanceTimersByTimeAsync(15_000);
		// 12 GiB is four times floor + layers: not below, so the next look is 15 s away
		state.free = 2 * GIB;
		await vi.advanceTimersByTimeAsync(14_000);
		expect(w.low).toEqual([]);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(w.low).toHaveLength(1);

		const near = { free: 12 * GIB - 1, overlay: 2 * GIB };
		const close = watch(near);
		await vi.advanceTimersByTimeAsync(15_000);
		near.free = 2 * GIB;
		await vi.advanceTimersByTimeAsync(3_000);
		expect(close.low).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	test("a probe that fails stops nothing and is logged once", async () => {
		const w = watch({ free: new Error("no such folder"), overlay: 0 });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(w.low).toEqual([]);
		expect(w.logged).toEqual([
			"the room in the VM pool could not be looked at: no such folder",
		]);
		w.handle.stop();
	});

	test("stop clears the timer, and nothing is said after it", async () => {
		const state = { free: 0, overlay: 0 };
		const w = watch(state);
		w.handle.stop();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(w.low).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});
});
