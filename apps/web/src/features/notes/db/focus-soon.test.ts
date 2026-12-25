import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { focusSoon } from "./focus-soon";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	vi.useRealTimers();
	document.body.replaceChildren();
});

describe("focus after a panel has gone", () => {
	it("waits while what holds the element is still inert", () => {
		const box = document.createElement("div");
		const button = document.createElement("button");
		box.setAttribute("inert", "");
		box.append(button);
		document.body.append(box);
		focusSoon(() => button);
		vi.advanceTimersByTime(5);
		expect(document.activeElement).toBe(document.body);
		box.removeAttribute("inert");
		vi.advanceTimersByTime(100);
		expect(document.activeElement).toBe(button);
	});

	it("does nothing for what is not there", () => {
		focusSoon(() => null);
		vi.runAllTimers();
		expect(document.activeElement).toBe(document.body);
	});
});
