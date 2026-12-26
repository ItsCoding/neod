import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { allowedMore } from "@/lib/allowed-more";
import { trpcError } from "@/test/errors";
import { useActivityLive } from "./useActivity";

const mocks = vi.hoisted(() => ({ live: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: { activity: { live: { subscribe: mocks.live } } },
}));

type Handlers = {
	onData: (event: unknown) => void;
	onError: (error: unknown) => void;
};

function wrapper({ children }: { children: ReactNode }) {
	return createElement(
		QueryClientProvider,
		{ client: new QueryClient() },
		children,
	);
}

describe("useActivityLive", () => {
	it("asks a refused feed once more when this network may do more", async () => {
		let handlers: Handlers | undefined;
		const unsubscribe = vi.fn();
		mocks.live.mockImplementation((_input: unknown, h: Handlers) => {
			handlers = h;
			return { unsubscribe };
		});
		const view = renderHook(() => useActivityLive(), { wrapper });
		act(() =>
			handlers?.onError(trpcError("Not from this network.", "FORBIDDEN")),
		);
		expect(mocks.live).toHaveBeenCalledTimes(1);
		act(() => allowedMore());
		expect(mocks.live).toHaveBeenCalledTimes(2);
		act(() => handlers?.onData({ kind: "snapshot", latest: null }));
		expect(view.result.current.conn).toBe("live");
		act(() => allowedMore());
		expect(mocks.live).toHaveBeenCalledTimes(2);
		view.unmount();
		await waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(2));
	});
});
