import type { PublicHostname } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMachineHostnames } from "@/features/machines/queries";
import { publicHostname } from "./test-fixtures";
import {
	cloudflareConfigKey,
	hostnamesKey,
	machineHostnamesKey,
	publishingKey,
	refreshPublishing,
	UNSETTLED_POLL_MS,
	usePublicHostnames,
} from "./tunnel";

const api = vi.hoisted(() => ({
	cloudflare: { hostnames: vi.fn() },
	machines: { hostnames: { list: { query: vi.fn() } } },
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		cloudflare: { hostnames: { query: api.cloudflare.hostnames } },
		machines: api.machines,
	},
}));

const wrap = () => {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{children}</QueryClientProvider>
	);
	return { client, wrapper };
};

const pending = (over: Partial<PublicHostname> = {}) =>
	publicHostname({ hostname: "web.example.org", dns: "pending", ...over });

describe("refreshPublishing", () => {
	it("asks again for everything that shows the names of a stack", () => {
		const { client } = wrap();
		const invalidate = vi.spyOn(client, "invalidateQueries");
		refreshPublishing(client, { stack: "webapp" });
		const keys = invalidate.mock.calls.map((c) => c[0]?.queryKey);
		expect(keys).toEqual(
			expect.arrayContaining([
				publishingKey("webapp"),
				hostnamesKey,
				cloudflareConfigKey,
				["docker", "stacks"],
				["desktop", "services"],
				["docker", "stack", "webapp"],
			]),
		);
	});

	it("for a machine: its own names, the public list and the Cloudflare config, no stack keys", () => {
		const { client } = wrap();
		const invalidate = vi.spyOn(client, "invalidateQueries");
		refreshPublishing(client, { machine: "dev" });
		const keys = invalidate.mock.calls.map((c) => c[0]?.queryKey);
		expect(keys).toEqual(
			expect.arrayContaining([
				machineHostnamesKey("dev"),
				hostnamesKey,
				cloudflareConfigKey,
			]),
		);
		expect(keys).not.toContainEqual(["docker", "stacks"]);
	});
});

describe("names that are still being set up", () => {
	beforeEach(() => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		api.cloudflare.hostnames.mockReset();
		api.machines.hostnames.list.query.mockReset();
	});
	afterEach(() => vi.useRealTimers());

	it("the public list is asked again while a name's DNS is pending, and stops when every name is settled", async () => {
		api.cloudflare.hostnames
			.mockResolvedValueOnce([pending()])
			.mockResolvedValue([pending({ dns: "ok" })]);
		const { wrapper } = wrap();
		const { result } = renderHook(() => usePublicHostnames(true), { wrapper });
		await waitFor(() => expect(result.current.data?.[0]?.dns).toBe("pending"));
		await vi.advanceTimersByTimeAsync(UNSETTLED_POLL_MS + 100);
		await waitFor(() => expect(result.current.data?.[0]?.dns).toBe("ok"));
		const calls = api.cloudflare.hostnames.mock.calls.length;
		await vi.advanceTimersByTimeAsync(UNSETTLED_POLL_MS * 3);
		expect(api.cloudflare.hostnames.mock.calls.length).toBe(calls);
	});

	it("a settled list is not polled at all", async () => {
		api.cloudflare.hostnames.mockResolvedValue([pending({ dns: "ok" })]);
		const { wrapper } = wrap();
		renderHook(() => usePublicHostnames(true), { wrapper });
		await waitFor(() => expect(api.cloudflare.hostnames).toHaveBeenCalled());
		await vi.advanceTimersByTimeAsync(UNSETTLED_POLL_MS * 3);
		expect(api.cloudflare.hostnames).toHaveBeenCalledTimes(1);
	});

	it("the names of a machine are asked again while one is pending", async () => {
		api.machines.hostnames.list.query
			.mockResolvedValueOnce([pending({ stack: null, machine: "dev" })])
			.mockResolvedValue([pending({ stack: null, machine: "dev", dns: "ok" })]);
		const { wrapper } = wrap();
		const { result } = renderHook(() => useMachineHostnames("dev", true), {
			wrapper,
		});
		await waitFor(() => expect(result.current.data?.[0]?.dns).toBe("pending"));
		await vi.advanceTimersByTimeAsync(UNSETTLED_POLL_MS + 100);
		await waitFor(() => expect(result.current.data?.[0]?.dns).toBe("ok"));
	});

	it("a deliberate change after the poll gave up gives a still pending name its few minutes again (review m-14)", async () => {
		api.cloudflare.hostnames.mockResolvedValue([pending()]);
		const { client, wrapper } = wrap();
		renderHook(() => usePublicHostnames(true), { wrapper });
		await waitFor(() => expect(api.cloudflare.hostnames).toHaveBeenCalled());
		await vi.advanceTimersByTimeAsync(4 * 60_000);
		const gaveUp = api.cloudflare.hostnames.mock.calls.length;
		await vi.advanceTimersByTimeAsync(UNSETTLED_POLL_MS * 3);
		expect(api.cloudflare.hostnames.mock.calls.length).toBe(gaveUp);
		// the owner edits the name: the lists are refreshed, and the same pending name is watched again
		await act(async () => {
			await refreshPublishing(client, { stack: "webapp" });
		});
		const afterEdit = api.cloudflare.hostnames.mock.calls.length;
		await vi.advanceTimersByTimeAsync(UNSETTLED_POLL_MS * 3);
		expect(api.cloudflare.hostnames.mock.calls.length).toBeGreaterThan(
			afterEdit,
		);
	});

	it("gives up after a few minutes: a name that stays pending is not asked about forever", async () => {
		api.cloudflare.hostnames.mockResolvedValue([pending()]);
		const { wrapper } = wrap();
		renderHook(() => usePublicHostnames(true), { wrapper });
		await waitFor(() => expect(api.cloudflare.hostnames).toHaveBeenCalled());
		await vi.advanceTimersByTimeAsync(4 * 60_000);
		const calls = api.cloudflare.hostnames.mock.calls.length;
		await vi.advanceTimersByTimeAsync(UNSETTLED_POLL_MS * 5);
		expect(api.cloudflare.hostnames.mock.calls.length).toBe(calls);
	});
});
