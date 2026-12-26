import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allowedMore, onceAllowedMore, watchReturn } from "./allowed-more";

let stop: () => void;
let visibility: DocumentVisibilityState;
const stops: (() => void)[] = [];

beforeEach(() => {
	vi.useFakeTimers();
	visibility = "visible";
	vi.spyOn(document, "visibilityState", "get").mockImplementation(
		() => visibility,
	);
	stop = watchReturn();
});
afterEach(() => {
	stop();
	for (const cancel of stops.splice(0)) cancel();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function waiting(onReturn = true) {
	const again = vi.fn();
	stops.push(onceAllowedMore(again, { onReturn }));
	return again;
}
const show = (now: DocumentVisibilityState) => {
	visibility = now;
	document.dispatchEvent(new Event("visibilitychange"));
};
/** The computer sleeps: the clock moves on while no timer runs. */
const sleep = () => vi.setSystemTime(Date.now() + 10 * 60_000);

describe("what waits to be allowed more", () => {
	it("asks once when the tab is shown again, only where it wants that", () => {
		const terminal = waiting();
		const feed = waiting(false);
		show("hidden");
		expect(terminal).not.toHaveBeenCalled();
		show("visible");
		show("visible");
		expect(terminal).toHaveBeenCalledTimes(1);
		expect(feed).not.toHaveBeenCalled();
		allowedMore();
		expect(terminal).toHaveBeenCalledTimes(1);
		expect(feed).toHaveBeenCalledTimes(1);
	});

	it("asks once after the computer slept, not while it is only idle", () => {
		const terminal = waiting();
		vi.advanceTimersByTime(60_000);
		expect(terminal).not.toHaveBeenCalled();
		sleep();
		vi.advanceTimersByTime(60_000);
		expect(terminal).toHaveBeenCalledTimes(1);
	});

	it("asks once after a sleep also where the answer is another refusal", () => {
		const again = vi.fn(() => {
			stops.push(onceAllowedMore(again, { onReturn: true }));
		});
		stops.push(onceAllowedMore(again, { onReturn: true }));
		sleep();
		vi.advanceTimersByTime(60_000);
		expect(again).toHaveBeenCalledTimes(1);
	});

	it("asks too where the refusal arrives just after the computer woke", () => {
		sleep();
		vi.advanceTimersByTime(5_000);
		const terminal = waiting();
		vi.advanceTimersByTime(60_000);
		expect(terminal).toHaveBeenCalledTimes(1);
	});

	it("asks nothing for a tab that stays hidden", () => {
		show("hidden");
		const terminal = waiting();
		sleep();
		vi.advanceTimersByTime(60_000);
		expect(terminal).not.toHaveBeenCalled();
	});
});
