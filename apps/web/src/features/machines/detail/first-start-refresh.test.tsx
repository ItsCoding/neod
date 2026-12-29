import type { FirstStart } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEBIAN, detailOf } from "@/features/machines/test-fixtures";
import { useMachineDetail } from "./queries";

const get = vi.hoisted(() => vi.fn());
vi.mock("@/lib/trpc", () => ({
	trpcClient: { machines: { get: { query: get } } },
}));

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

// `failed` can become `confirmed`, and `given` can become `by-hand` with commands: the page reads them again.
it.each([
	["waiting", "cloud-init", 6],
	["given", "agent", 1],
	["failed", "agent", 1],
	["given", "by-hand", 0],
	["confirmed", "agent", 0],
	["by-hand", "by-hand", 0],
] as const)(
	"%s (%s) is read again %d times in a minute",
	async (state, way, times) => {
		get.mockReset().mockResolvedValue({
			...detailOf(DEBIAN),
			firstStart: { state, way } as FirstStart,
		});
		const client = new QueryClient();
		renderHook(() => useMachineDetail(DEBIAN.name), {
			wrapper: ({ children }: { children: ReactNode }) => (
				<QueryClientProvider client={client}>{children}</QueryClientProvider>
			),
		});
		await act(() => vi.advanceTimersByTimeAsync(60_500));
		expect(get).toHaveBeenCalledTimes(1 + times);
	},
);
