import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HEARTBEAT_MS, useHeartbeat } from "./useHeartbeat";

const ping = vi.hoisted(() => vi.fn());
vi.mock("@/lib/trpc", () => ({
	trpcClient: { auth: { ping: { query: ping } } },
}));

beforeEach(() => {
	vi.useFakeTimers();
	ping.mockReset().mockResolvedValue({ idleMinutes: 10, expiresAt: 0 });
});
afterEach(() => {
	vi.useRealTimers();
});

describe("useHeartbeat", () => {
	it("pings once a minute", async () => {
		renderHook(() => useHeartbeat(true));
		expect(ping).not.toHaveBeenCalled();
		await act(() => vi.advanceTimersByTimeAsync(HEARTBEAT_MS - 1));
		expect(ping).not.toHaveBeenCalled();
		await act(() => vi.advanceTimersByTimeAsync(1));
		expect(ping).toHaveBeenCalledTimes(1);
		await act(() => vi.advanceTimersByTimeAsync(2 * HEARTBEAT_MS));
		expect(ping).toHaveBeenCalledTimes(3);
	});

	it("is 60 seconds", () => {
		expect(HEARTBEAT_MS).toBe(60_000);
	});

	it("stops while the desktop is locked and starts again after the sign-in", async () => {
		const { rerender } = renderHook(({ active }) => useHeartbeat(active), {
			initialProps: { active: true },
		});
		await act(() => vi.advanceTimersByTimeAsync(HEARTBEAT_MS));
		expect(ping).toHaveBeenCalledTimes(1);
		rerender({ active: false });
		await act(() => vi.advanceTimersByTimeAsync(5 * HEARTBEAT_MS));
		expect(ping).toHaveBeenCalledTimes(1);
		rerender({ active: true });
		await act(() => vi.advanceTimersByTimeAsync(HEARTBEAT_MS));
		expect(ping).toHaveBeenCalledTimes(2);
	});

	it("stops on unmount", async () => {
		const { unmount } = renderHook(() => useHeartbeat(true));
		unmount();
		await act(() => vi.advanceTimersByTimeAsync(3 * HEARTBEAT_MS));
		expect(ping).not.toHaveBeenCalled();
	});

	it("survives a failed ping", async () => {
		ping.mockRejectedValue(new Error("down"));
		renderHook(() => useHeartbeat(true));
		await act(() => vi.advanceTimersByTimeAsync(2 * HEARTBEAT_MS));
		expect(ping).toHaveBeenCalledTimes(2);
	});
});
