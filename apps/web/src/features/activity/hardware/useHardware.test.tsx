import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { allowedMore } from "@/lib/allowed-more";
import { trpcError } from "@/test/errors";
import { BoxContext, type ShownBox } from "../box-context";
import { reading } from "./fixtures";
import {
	resetHardwareBuffer,
	useHardwareFacts,
	useHardwareLive,
	useHardwareSeries,
} from "./useHardware";

const mocks = vi.hoisted(() => ({
	live: vi.fn(),
	series: vi.fn(),
	facts: vi.fn(),
	me: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		activity: {
			hardware: {
				live: { subscribe: mocks.live },
				series: { query: mocks.series },
				facts: { query: mocks.facts },
			},
		},
	},
}));

type Handlers = {
	onData: (live: unknown) => void;
	onError: (error: unknown) => void;
	onConnectionStateChange: (state: { state: string }) => void;
};
let handlers: Handlers;
const unsubscribe = vi.fn();

function wrapper() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{children}</QueryClientProvider>
	);
}

function setVisibility(state: "visible" | "hidden") {
	Object.defineProperty(document, "visibilityState", {
		configurable: true,
		get: () => state,
	});
	act(() => {
		document.dispatchEvent(new Event("visibilitychange"));
	});
}

beforeEach(() => {
	resetHardwareBuffer();
	for (const m of Object.values(mocks)) m.mockReset();
	unsubscribe.mockReset();
	setVisibility("visible");
	mocks.live.mockImplementation((_input: unknown, h: Handlers) => {
		handlers = h;
		return { unsubscribe };
	});
});

describe("useHardwareLive", () => {
	it("keeps the readings when the page is left and opened again, and drops the ones older than five minutes", async () => {
		const now = Date.now();
		const first = renderHook(() => useHardwareLive(), { wrapper: wrapper() });
		// ten readings 28 s apart, the oldest 290 s old
		for (let i = 0; i < 10; i++)
			act(() =>
				handlers.onData({ ...reading(i), at: now - 290_000 + i * 28_000 }),
			);
		expect(first.result.current.recent).toHaveLength(10);
		first.unmount();
		await waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1));
		// twenty seconds later the oldest reading has left the five minute window
		vi.useFakeTimers({ toFake: ["Date"], now: now + 20_000 });
		try {
			const again = renderHook(() => useHardwareLive(), {
				wrapper: wrapper(),
			});
			expect(again.result.current.recent).toHaveLength(9);
			expect(again.result.current.latest?.at).toBe(now - 290_000 + 9 * 28_000);
		} finally {
			vi.useRealTimers();
		}
	});

	it("starts the line again after a silence, so the chart does not join the old readings to the new ones", async () => {
		const now = Date.now();
		const view = renderHook(() => useHardwareLive(), { wrapper: wrapper() });
		act(() => handlers.onData({ ...reading(0), at: now - 120_000 }));
		act(() => handlers.onData({ ...reading(1), at: now - 118_000 }));
		expect(view.result.current.recent).toHaveLength(2);
		act(() => handlers.onData({ ...reading(2), at: now }));
		expect(view.result.current.recent).toHaveLength(1);
		view.unmount();
		await waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1));
	});

	it("opens one subscription for two consumers and keeps the last 60 readings", async () => {
		const w = wrapper();
		const a = renderHook(() => useHardwareLive(), { wrapper: w });
		const b = renderHook(() => useHardwareLive(), { wrapper: w });
		expect(mocks.live).toHaveBeenCalledTimes(1);
		expect(a.result.current.latest).toBeNull();
		for (let i = 0; i < 70; i++) act(() => handlers.onData(reading(i)));
		expect(b.result.current.conn).toBe("live");
		expect(b.result.current.latest?.at).toBe(reading(69).at);
		expect(a.result.current.recent).toHaveLength(60);
		expect(a.result.current.recent[0]?.at).toBe(reading(10).at);
		a.unmount();
		b.unmount();
		await waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1));
	});

	it("holds no subscription while the page is hidden and opens one when it becomes visible", async () => {
		setVisibility("hidden");
		const { result } = renderHook(() => useHardwareLive(), {
			wrapper: wrapper(),
		});
		expect(mocks.live).not.toHaveBeenCalled();
		setVisibility("visible");
		await waitFor(() => expect(mocks.live).toHaveBeenCalledTimes(1));
		act(() => handlers.onData(reading(0)));
		expect(result.current.latest?.at).toBe(reading(0).at);
		setVisibility("hidden");
		await waitFor(() => expect(unsubscribe).toHaveBeenCalled());
		expect(result.current.latest).toBeNull();
	});

	it("asks a refused feed once more when this network may do more", async () => {
		const view = renderHook(() => useHardwareLive(), { wrapper: wrapper() });
		act(() =>
			handlers.onError(trpcError("Not from this network.", "FORBIDDEN")),
		);
		expect(mocks.live).toHaveBeenCalledTimes(1);
		act(() => allowedMore());
		expect(mocks.live).toHaveBeenCalledTimes(2);
		act(() => handlers.onData(reading(0)));
		expect(view.result.current.conn).toBe("live");
		act(() => allowedMore());
		expect(mocks.live).toHaveBeenCalledTimes(2);
		view.unmount();
		await waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(2));
	});

	it("is not started when it is not wanted", () => {
		renderHook(() => useHardwareLive(false), { wrapper: wrapper() });
		expect(mocks.live).not.toHaveBeenCalled();
	});

	it("survives a connection drop and says reconnecting", () => {
		const { result } = renderHook(() => useHardwareLive(), {
			wrapper: wrapper(),
		});
		act(() => handlers.onData(reading(0)));
		act(() => handlers.onConnectionStateChange({ state: "connecting" }));
		expect(result.current.conn).toBe("reconnecting");
		expect(result.current.latest?.at).toBe(reading(0).at);
		act(() => handlers.onData(reading(1)));
		expect(result.current.conn).toBe("live");
		expect(result.current.recent).toHaveLength(2);
	});

	it("asks again after a failure, but not when the server says the feature is not there", () => {
		vi.useFakeTimers();
		try {
			const { result } = renderHook(() => useHardwareLive(), {
				wrapper: wrapper(),
			});
			act(() => handlers.onError(new Error("boom")));
			expect(result.current.conn).toBe("reconnecting");
			act(() => {
				vi.advanceTimersByTime(5_000);
			});
			expect(mocks.live).toHaveBeenCalledTimes(2);
			const notFound = trpcError("Not found", "NOT_FOUND");
			act(() => handlers.onError(notFound));
			act(() => {
				vi.advanceTimersByTime(30_000);
			});
			expect(mocks.live).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("useHardwareLive and a session that ended", () => {
	it("re-checks auth.me at once for an UNAUTHENTICATED error and does not retry", () => {
		vi.useFakeTimers();
		try {
			const client = new QueryClient();
			const invalidate = vi.spyOn(client, "invalidateQueries");
			renderHook(() => useHardwareLive(), {
				wrapper: ({ children }: { children: ReactNode }) => (
					<QueryClientProvider client={client}>{children}</QueryClientProvider>
				),
			});
			act(() =>
				handlers.onError(trpcError("Sign in first", "UNAUTHENTICATED")),
			);
			expect(invalidate).toHaveBeenCalledWith({ queryKey: ["auth", "me"] });
			act(() => {
				vi.advanceTimersByTime(30_000);
			});
			expect(mocks.live).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("useHardwareSeries", () => {
	it("asks in groups of 32 names and merges the answers", async () => {
		const names = Array.from({ length: 70 }, (_, i) => `cpu.thread.${i}.usage`);
		mocks.series.mockImplementation(
			async (input: { names: string[]; range: string }) =>
				input.names.map((name) => ({
					name,
					points: [{ at: 1, value: 1 }],
				})),
		);
		const { result } = renderHook(() => useHardwareSeries(names, "1h"), {
			wrapper: wrapper(),
		});
		await waitFor(() => expect(result.current.data).toHaveLength(70));
		expect(mocks.series).toHaveBeenCalledTimes(3);
		expect(
			mocks.series.mock.calls.map(
				(c) => (c[0] as { names: string[] }).names.length,
			),
		).toEqual([32, 32, 6]);
		expect(mocks.series.mock.calls[0]?.[0]).toMatchObject({ range: "1h" });
		expect(result.current.data?.map((l) => l.name)).toEqual(names);
	});

	it("does not ask while disabled", () => {
		renderHook(() => useHardwareSeries(["power.package.w"], "1h", false), {
			wrapper: wrapper(),
		});
		expect(mocks.series).not.toHaveBeenCalled();
	});
});

describe("useHardwareFacts", () => {
	it("reads the facts once", async () => {
		mocks.facts.mockResolvedValue({ threadCount: 12 });
		const { result } = renderHook(() => useHardwareFacts(), {
			wrapper: wrapper(),
		});
		await waitFor(() =>
			expect(result.current.data).toEqual({ threadCount: 12 }),
		);
	});
});

describe("the readings of a second box", () => {
	const BOX = "box-00000b02";
	const view: ShownBox = {
		box: BOX,
		name: "second-box",
		color: "violet",
		state: "live",
		since: null,
		lastAt: null,
		hostName: "neo-host",
	};
	/** Which computer's page the hook is on; changed between renders. */
	function boxed() {
		const Plain = wrapper();
		const shown: { box: ShownBox | null } = { box: null };
		return {
			shown,
			wrapper: ({ children }: { children: ReactNode }) => (
				<Plain>
					{createElement(BoxContext.Provider, { value: shown.box }, children)}
				</Plain>
			),
		};
	}

	it("asks for the box by name, and never shows this server's readings as its", () => {
		const at = boxed();
		const { result, rerender } = renderHook(() => useHardwareLive(), {
			wrapper: at.wrapper,
		});
		expect(mocks.live).toHaveBeenLastCalledWith(undefined, expect.anything());
		act(() => handlers.onData(reading(0, { at: Date.now() })));
		expect(result.current.recent).toHaveLength(1);

		at.shown.box = view;
		rerender();
		expect(mocks.live).toHaveBeenLastCalledWith(
			{ box: BOX },
			expect.anything(),
		);
		expect(result.current.latest).toBeNull();
		expect(result.current.recent).toEqual([]);

		act(() => handlers.onData(reading(1, { at: Date.now() })));
		expect(result.current.recent).toHaveLength(1);
		at.shown.box = null;
		rerender();
		// this server's own kept readings are back, without the box's
		expect(result.current.recent.map((r) => r.temps[0]?.celsius)).toEqual([62]);
	});

	it("asks for the box's facts and history by name, under keys of their own", async () => {
		mocks.facts.mockResolvedValue({});
		mocks.series.mockImplementation((input: { box?: string }) =>
			input.box
				? new Promise(() => {})
				: Promise.resolve([{ name: "a", points: [] }]),
		);
		const at = boxed();
		const { result, rerender } = renderHook(
			() => ({
				facts: useHardwareFacts(),
				series: useHardwareSeries(["a"], "1h"),
			}),
			{ wrapper: at.wrapper },
		);
		await waitFor(() => expect(result.current.series.data).toBeDefined());
		expect(mocks.series).toHaveBeenLastCalledWith({
			names: ["a"],
			range: "1h",
		});
		at.shown.box = view;
		rerender();
		expect(result.current.series.data).toBeUndefined();
		await waitFor(() =>
			expect(mocks.series).toHaveBeenLastCalledWith({
				names: ["a"],
				range: "1h",
				box: BOX,
			}),
		);
		expect(mocks.facts).toHaveBeenLastCalledWith({ box: BOX });
	});
});
