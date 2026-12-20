import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setCover } from "./signed-out";
import { useInFrontInterval, useRefetchOnFront } from "./visible-interval";
import { type WindowApi, WindowContext } from "./window";

const client = new QueryClient();

function wrapperFor(visible: boolean | undefined) {
	return ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>
			{visible === undefined ? (
				children
			) : (
				<WindowContext.Provider
					value={{ window: { id: "w" } as WindowApi, visible }}
				>
					{children}
				</WindowContext.Provider>
			)}
		</QueryClientProvider>
	);
}

function setTab(state: "visible" | "hidden") {
	Object.defineProperty(document, "visibilityState", {
		configurable: true,
		get: () => state,
	});
	document.dispatchEvent(new Event("visibilitychange"));
}

afterEach(() => {
	act(() => setTab("visible"));
	vi.restoreAllMocks();
});

describe("useInFrontInterval", () => {
	it("is the interval in the classic view while the tab is shown", () => {
		const { result } = renderHook(() => useInFrontInterval(15_000), {
			wrapper: wrapperFor(undefined),
		});
		expect(result.current).toBe(15_000);
	});

	it("is false while the hosting window is minimized", () => {
		const { result } = renderHook(() => useInFrontInterval(15_000), {
			wrapper: wrapperFor(false),
		});
		expect(result.current).toBe(false);
	});

	it("is false while the browser tab is hidden and the interval again when it returns", () => {
		const { result } = renderHook(() => useInFrontInterval(15_000), {
			wrapper: wrapperFor(true),
		});
		expect(result.current).toBe(15_000);
		act(() => setTab("hidden"));
		expect(result.current).toBe(false);
		act(() => setTab("visible"));
		expect(result.current).toBe(15_000);
	});

	it("reads the stale query once when the page returns to the front", () => {
		const refetch = vi
			.spyOn(client, "refetchQueries")
			.mockResolvedValue(undefined);
		renderHook(() => useInFrontInterval(15_000, ["lan", "topology"]), {
			wrapper: wrapperFor(true),
		});
		expect(refetch).not.toHaveBeenCalled();
		act(() => setTab("hidden"));
		expect(refetch).not.toHaveBeenCalled();
		act(() => setTab("visible"));
		expect(refetch).toHaveBeenCalledTimes(1);
		expect(refetch).toHaveBeenCalledWith({
			queryKey: ["lan", "topology"],
			stale: true,
			type: "active",
		});
	});
});

describe("useRefetchOnFront (variable intervals)", () => {
	it("says whether the page is in front and reads the stale query once on return", () => {
		const refetch = vi
			.spyOn(client, "refetchQueries")
			.mockResolvedValue(undefined);
		const { result } = renderHook(() => useRefetchOnFront(["disk", "scan"]), {
			wrapper: wrapperFor(true),
		});
		expect(result.current).toBe(true);
		act(() => setTab("hidden"));
		expect(result.current).toBe(false);
		expect(refetch).not.toHaveBeenCalled();
		act(() => setTab("visible"));
		expect(result.current).toBe(true);
		expect(refetch).toHaveBeenCalledTimes(1);
	});
});

describe("a cover over the desktop", () => {
	it("is not in front while the signed-out sign-in covers the desktop", () => {
		const { result } = renderHook(() => useInFrontInterval(15_000), {
			wrapper: wrapperFor(true),
		});
		expect(result.current).toBe(15_000);
		act(() => setCover("signed-out"));
		expect(result.current).toBe(false);
		act(() => setCover(null));
		expect(result.current).toBe(15_000);
	});
});
