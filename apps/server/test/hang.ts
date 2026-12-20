import { vi } from "vitest";

// Helpers for tests of a share that hangs. The deadlines are fake timers (`vi.useFakeTimers({ toFake: ["setTimeout",
// "clearTimeout"] })`), so a deadline passes when the test says so and never because the machine was slow. Promises,
// `setImmediate` and real file calls stay real.

/** Lets promise reactions and real file calls run until `done` holds. The fake clock is not touched. */
export async function until(done: () => boolean): Promise<void> {
	// Waits for events, not for time: the limit only ends a test that can never come true (Date is not faked).
	const giveUp = Date.now() + 20_000;
	while (!done() && Date.now() < giveUp)
		await new Promise((resolve) => setImmediate(resolve));
	if (!done()) throw new Error("the condition did not come true");
}

/** A few turns of the event loop: whatever is already settled has run its reactions. */
export async function turns(count = 20): Promise<void> {
	for (let i = 0; i < count; i++)
		await new Promise((resolve) => setImmediate(resolve));
}

/**
 * A driver for `work` that waits for calls that never answer: `hung()` is the number of calls that were started and held
 * back so far. Whenever it has grown and `work` is not finished, the deadline of those calls passes. The clock moves only
 * after a call has hung, so a call that is still on its way (a real file call) can never be cut off.
 */
export function driver(
	hung: () => number,
	deadlineMs: number,
): <T>(work: Promise<T>) => Promise<T> {
	return async (work) => {
		let finished = false;
		const end = () => {
			finished = true;
		};
		work.then(end, end);
		let handled = hung();
		while (!finished) {
			await until(() => finished || hung() > handled);
			if (finished) break;
			handled = hung();
			await vi.advanceTimersByTimeAsync(deadlineMs + 1);
		}
		return work;
	};
}
