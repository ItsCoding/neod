import { afterEach, describe, expect, test, vi } from "vitest";
import { retrying } from "./retrying.js";

afterEach(() => void vi.useRealTimers());

describe("retrying", () => {
	test("makes the step again after growing pauses until it works once", async () => {
		vi.useFakeTimers();
		const at: number[] = [];
		const begun = Date.now();
		let fails = 3;
		const retry = retrying(
			async () => {
				at.push(Date.now() - begun);
				if (fails-- > 0) throw new Error("docker did not finish in time");
			},
			1_000,
			3_000,
		);
		retry.schedule();
		retry.schedule();

		await vi.advanceTimersByTimeAsync(60_000);

		expect(at).toEqual([1_000, 3_000, 6_000, 9_000]);
	});

	test("nothing is made after stop, also when a try is under way", async () => {
		vi.useFakeTimers();
		let tries = 0;
		let fail = () => {};
		const retry = retrying(
			() =>
				new Promise((_, reject) => {
					tries++;
					fail = () => reject(new Error("no answer"));
				}),
			1_000,
		);
		retry.schedule();
		await vi.advanceTimersByTimeAsync(1_000);
		retry.stop();
		fail();
		await vi.advanceTimersByTimeAsync(60_000);
		retry.schedule();
		await vi.advanceTimersByTimeAsync(60_000);

		expect(tries).toBe(1);
	});
});
