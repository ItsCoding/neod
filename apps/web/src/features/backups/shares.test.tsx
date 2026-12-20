import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBackupShares } from "./shared";

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/lib/trpc", () => ({
	trpcClient: { storage: { mounts: { list: { query: mocks.list } } } },
}));

const mount = (name: string, purposes: string[]) => ({
	spec: { name },
	purposes,
});

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => vi.useRealTimers());

describe("useBackupShares", () => {
	it("looks again while there is no share for backups, so a share that is added shows up", async () => {
		mocks.list.mockReset().mockResolvedValue([mount("media", ["docker"])]);
		const client = new QueryClient();
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		);
		const { result } = renderHook(() => useBackupShares(), { wrapper });
		await vi.waitFor(() => expect(result.current.data).toEqual([]));

		// the owner adds the share in Disk and comes back: the next look finds it
		mocks.list
			.mockReset()
			.mockResolvedValue([
				mount("media", ["docker"]),
				mount("nas", ["backups"]),
			]);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5500);
		});
		await vi.waitFor(() =>
			expect(result.current.data?.map((s) => s.name)).toEqual(["nas"]),
		);

		// with a share there is nothing to wait for: no more looks
		const calls = mocks.list.mock.calls.length;
		await act(async () => {
			await vi.advanceTimersByTimeAsync(20_000);
		});
		expect(mocks.list.mock.calls.length).toBe(calls);
	});
});
