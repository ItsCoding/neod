import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTopProcesses } from "./useTopProcesses";

type Handlers = {
	onData: (event: unknown) => void;
	onError: (error: unknown) => void;
	onConnectionStateChange: (state: { state: string }) => void;
};

const mocks = vi.hoisted(() => ({
	subscribe: vi.fn(),
	handlers: [] as unknown[],
}));

vi.mock("@/features/activity/useVisible", () => ({ useVisible: () => true }));
vi.mock("@/lib/session", () => ({ meQueryKey: ["me"] }));
vi.mock("@/lib/errors", () => ({
	neoCode: (error: unknown) => (error as { code?: string }).code,
	isConfirmRequired: () => false,
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: { processes: { live: { subscribe: mocks.subscribe } } },
}));

const wrapper = ({ children }: { children: ReactNode }) => (
	<QueryClientProvider client={new QueryClient()}>
		{children}
	</QueryClientProvider>
);

const handlers = (n: number) => mocks.handlers[n] as Handlers;
const top = {
	kind: "top",
	top: { processes: [], totalProcesses: 3 },
};

beforeEach(() => {
	vi.useFakeTimers();
	mocks.handlers = [];
	mocks.subscribe.mockReset();
	mocks.subscribe.mockImplementation((_input: unknown, h: unknown) => {
		mocks.handlers.push(h);
		return { unsubscribe: vi.fn() };
	});
});
afterEach(() => void vi.useRealTimers());

describe("the Top processes feed", () => {
	it("asks again when the server's limit of open lists was hit, and shows the list once it is free", () => {
		const { result } = renderHook(() => useTopProcesses(true, 0), { wrapper });
		expect(mocks.subscribe).toHaveBeenCalledTimes(1);
		act(() => {
			handlers(0).onError(
				Object.assign(new Error("Too many process lists are open."), {
					code: "UNAVAILABLE",
				}),
			);
		});
		expect(result.current.unavailable).toMatch(/Too many process lists/);
		act(() => void vi.advanceTimersByTime(60_000));
		expect(mocks.subscribe).toHaveBeenCalledTimes(2);
		act(() => handlers(1).onData(top));
		expect(result.current.unavailable).toBeNull();
		expect(result.current.top?.totalProcesses).toBe(3);
	});

	it("does not ask again when the owner may not see the list", () => {
		const { result } = renderHook(() => useTopProcesses(true, 0), { wrapper });
		act(() => {
			handlers(0).onError(
				Object.assign(new Error("Not allowed"), { code: "FORBIDDEN" }),
			);
		});
		act(() => void vi.advanceTimersByTime(300_000));
		expect(mocks.subscribe).toHaveBeenCalledTimes(1);
		expect(result.current.unavailable).toBe("Not allowed");
	});
});
