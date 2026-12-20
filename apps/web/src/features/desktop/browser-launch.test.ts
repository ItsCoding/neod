import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clearBrowserTabRequests,
	onBrowserTabRequest,
	requestBrowserTab,
} from "./browser-launch";

afterEach(() => {
	clearBrowserTabRequests();
	vi.useRealTimers();
});

describe("browser tab requests", () => {
	it("reach every listener", () => {
		const a = vi.fn();
		const b = vi.fn();
		const stopA = onBrowserTabRequest(a);
		const stopB = onBrowserTabRequest(b);
		requestBrowserTab();
		expect(a).toHaveBeenCalledOnce();
		expect(b).toHaveBeenCalledOnce();
		stopA();
		stopB();
	});

	it("stop reaching a listener that stopped", () => {
		const listener = vi.fn();
		onBrowserTabRequest(listener)();
		requestBrowserTab();
		expect(listener).not.toHaveBeenCalled();
	});

	it("wait for the window that is still loading, one tab per request", () => {
		requestBrowserTab();
		requestBrowserTab();
		const listener = vi.fn();
		const stop = onBrowserTabRequest(listener);
		expect(listener).toHaveBeenCalledTimes(2);
		// delivered once: a later window does not get them again
		stop();
		const later = vi.fn();
		onBrowserTabRequest(later)();
		expect(later).not.toHaveBeenCalled();
	});

	it("are forgotten when no window came for them", () => {
		vi.useFakeTimers();
		requestBrowserTab();
		vi.advanceTimersByTime(6_000);
		const listener = vi.fn();
		onBrowserTabRequest(listener)();
		expect(listener).not.toHaveBeenCalled();
	});
});
