import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { START_WAIT_MS, waitAMoment } from "./start-wait.js";

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

/** A step that ends when the test says so. */
function step() {
	let done = () => {};
	let fail = (_error: Error) => {};
	const work = new Promise<void>((resolve, reject) => {
		done = resolve;
		fail = reject;
	});
	return { run: () => work, done: () => done(), fail: (e: Error) => fail(e) };
}

describe("a step of the start that asks something that may not answer", () => {
	test("is waited for while it answers in time", async () => {
		const asked = step();
		let over = false;
		const waited = waitAMoment(asked.run, () => {}).then(() => {
			over = true;
		});
		await vi.advanceTimersByTimeAsync(START_WAIT_MS - 1);
		expect(over).toBe(false);
		asked.done();
		await waited;
		expect(vi.getTimerCount()).toBe(0);
	});

	test("that fails in time fails the start as before", async () => {
		const reported: unknown[] = [];
		const asked = step();
		const waited = waitAMoment(asked.run, (e) => reported.push(e));
		asked.fail(new Error("the database is broken"));
		await expect(waited).rejects.toThrow("the database is broken");
		expect(reported).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	test("that does not answer is left behind, and what it throws later is reported", async () => {
		const reported: unknown[] = [];
		const asked = step();
		const waited = waitAMoment(asked.run, (e) => reported.push(e));
		await vi.advanceTimersByTimeAsync(START_WAIT_MS);
		await waited;
		const error = new Error("docker did not finish in time");
		asked.fail(error);
		await vi.advanceTimersByTimeAsync(0);
		expect(reported).toEqual([error]);
	});
});
