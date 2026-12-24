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

	test("a try that fails for another reason than the one before is told, once", async () => {
		vi.useFakeTimers();
		const late = "docker did not finish in time";
		const held = "the container cannot be removed";
		const outcomes: (string | null)[] = [late, late, held, held, null, held];
		const told: string[] = [];
		const retry = retrying(
			async () => {
				const message = outcomes.shift();
				if (message) throw new Error(message);
			},
			1_000,
			1_000,
			(error) => told.push((error as Error).message),
		);
		// the caller told of the failure it hands over
		retry.schedule(new Error(late));
		await vi.advanceTimersByTimeAsync(60_000);
		expect(told).toEqual([held]);

		// after a try that worked, the same reason is news again
		retry.schedule();
		await vi.advanceTimersByTimeAsync(1_000);
		retry.stop();
		expect(told).toEqual([held, held]);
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
