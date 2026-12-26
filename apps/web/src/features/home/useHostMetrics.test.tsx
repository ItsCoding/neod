import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { TRPCClientError } from "@trpc/client";
import type { ReactNode } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { allowedMore } from "@/lib/allowed-more";

type Handlers = {
	onData(event: unknown): void;
	onError(error: unknown): void;
};
const live: Handlers[] = [];

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		metrics: {
			live: {
				subscribe: (_: undefined, handlers: Handlers) => {
					live.push(handlers);
					return { unsubscribe: () => {} };
				},
			},
			history: { query: () => Promise.resolve([]) },
		},
	},
}));

const { useHostMetrics } = await import("./useHostMetrics");

const refusal = () =>
	Object.assign(
		new TRPCClientError("Activity is not available from Tailscale."),
		{ data: { neoCode: "FORBIDDEN" } },
	);

const wrapper = ({ children }: { children: ReactNode }) => (
	<QueryClientProvider client={new QueryClient()}>
		{children}
	</QueryClientProvider>
);

afterEach(() => {
	live.length = 0;
});

describe("useHostMetrics and the access policy", () => {
	test("a refused feed is asked again once this network may do more", async () => {
		const view = renderHook(() => useHostMetrics("1h"), { wrapper });
		act(() => live[0]?.onError(refusal()));
		await waitFor(() => expect(view.result.current.conn).toBe("refused"));
		expect(live).toHaveLength(1);

		act(() => allowedMore());

		expect(live).toHaveLength(2);
		act(() => live[1]?.onData({ kind: "snapshot", latest: null }));
		await waitFor(() => expect(view.result.current.conn).toBe("live"));
		expect(view.result.current.refused).toBeUndefined();
		view.unmount();
	});
});
