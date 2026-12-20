import type { LaneMessage } from "@neo/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ subscribe: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		terminal: { claude: { lane: { subscribe: mocks.subscribe } } },
	},
}));

import { forgetLanes, useClaudeLane } from "./useClaudeLane";

const S = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
type Handlers = {
	onData: (m: LaneMessage) => void;
	onError: (e: unknown) => void;
	onComplete?: () => void;
};
const subscriptions: Array<{
	input: unknown;
	handlers: Handlers;
	unsubscribe: ReturnType<typeof vi.fn>;
}> = [];

function setVisibility(state: "visible" | "hidden") {
	Object.defineProperty(document, "visibilityState", {
		value: state,
		configurable: true,
	});
	document.dispatchEvent(new Event("visibilitychange"));
}
beforeEach(() => {
	forgetLanes();
	subscriptions.length = 0;
	setVisibility("visible");
	mocks.subscribe.mockImplementation((input: unknown, handlers: Handlers) => {
		const unsubscribe = vi.fn();
		subscriptions.push({ input, handlers, unsubscribe });
		return { unsubscribe };
	});
});
afterEach(() => {
	vi.clearAllMocks();
	vi.useRealTimers();
});

function wrapper({ children }: { children: ReactNode }) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
const snap = (): LaneMessage => ({
	type: "lane-snapshot",
	sessionId: S,
	agentId: "a1",
	items: [
		{
			id: "x",
			at: "t",
			lane: "a1",
			kind: "assistant-text",
			messageId: "m",
			text: "x",
		},
	],
	todos: [],
	cutBefore: false,
	skipped: 0,
});

describe("useClaudeLane", () => {
	it("subscribes with the ids and shows the snapshot", () => {
		const { result } = renderHook(
			() => useClaudeLane("abcdefghij", S, "a1", true),
			{ wrapper },
		);
		expect(mocks.subscribe).toHaveBeenCalledWith(
			{ id: "abcdefghij", sessionId: S, agentId: "a1" },
			expect.anything(),
		);
		act(() => subscriptions[0]?.handlers.onData(snap()));
		expect(result.current.state.items.map((i) => i.id)).toEqual(["x"]);
	});

	it("does not subscribe without a session or while disabled", () => {
		const { rerender } = renderHook(
			({ session, on }: { session: string | null; on: boolean }) =>
				useClaudeLane("abcdefghij", session, "a1", on),
			{ wrapper, initialProps: { session: null as string | null, on: true } },
		);
		expect(mocks.subscribe).not.toHaveBeenCalled();
		rerender({ session: S, on: false });
		expect(mocks.subscribe).not.toHaveBeenCalled();
		rerender({ session: S, on: true });
		expect(mocks.subscribe).toHaveBeenCalledTimes(1);
	});

	it("stops while the page is hidden and opens again with a fresh snapshot", () => {
		renderHook(() => useClaudeLane("abcdefghij", S, "a1", true), { wrapper });
		act(() => setVisibility("hidden"));
		expect(subscriptions[0]?.unsubscribe).toHaveBeenCalledTimes(1);
		act(() => setVisibility("visible"));
		expect(mocks.subscribe).toHaveBeenCalledTimes(2);
	});

	it("a closed lane keeps its rows and the subscription ends", () => {
		const { result } = renderHook(
			() => useClaudeLane("abcdefghij", S, "a1", true),
			{ wrapper },
		);
		act(() => subscriptions[0]?.handlers.onData(snap()));
		act(() =>
			subscriptions[0]?.handlers.onData({
				type: "lane-closed",
				sessionId: S,
				agentId: "a1",
				reason: "gone",
			}),
		);
		expect(result.current.state.closed).toBe("gone");
		expect(result.current.state.items).toHaveLength(1);
		expect(subscriptions[0]?.unsubscribe).toHaveBeenCalledTimes(1);
		expect(mocks.subscribe).toHaveBeenCalledTimes(1);
	});

	it("a lane that closed as gone asks again when its card is opened again", () => {
		const first = renderHook(() => useClaudeLane("abcdefghij", S, "a1", true), {
			wrapper,
		});
		act(() => subscriptions[0]?.handlers.onData(snap()));
		act(() =>
			subscriptions[0]?.handlers.onData({
				type: "lane-closed",
				sessionId: S,
				agentId: "a1",
				reason: "gone",
			}),
		);
		expect(first.result.current.state.closed).toBe("gone");
		first.unmount();
		const again = renderHook(() => useClaudeLane("abcdefghij", S, "a1", true), {
			wrapper,
		});
		expect(again.result.current.state.closed).toBeNull();
		expect(again.result.current.state.items).toHaveLength(1);
		expect(mocks.subscribe).toHaveBeenCalledTimes(2);
	});

	it("a new Claude session leaves the lane with the rows it showed and asks the new conversation for nothing", () => {
		const { result, rerender } = renderHook(
			({ session }: { session: string }) =>
				useClaudeLane("abcdefghij", session, "a1", true),
			{ wrapper, initialProps: { session: S } },
		);
		act(() => subscriptions[0]?.handlers.onData(snap()));
		rerender({ session: S2 });
		expect(result.current.state.items.map((i) => i.id)).toEqual(["x"]);
		expect(result.current.state.closed).toBe("session-changed");
		expect(subscriptions[0]?.unsubscribe).toHaveBeenCalledTimes(1);
		expect(mocks.subscribe).toHaveBeenCalledTimes(1);
		// the server's own word about it changes nothing
		act(() =>
			subscriptions[0]?.handlers.onData({
				type: "lane-closed",
				sessionId: S,
				agentId: "a1",
				reason: "session-changed",
			}),
		);
		expect(result.current.state.items).toHaveLength(1);
		expect(mocks.subscribe).toHaveBeenCalledTimes(1);
	});

	it("a lane that was not open yet follows the new session", () => {
		const { rerender } = renderHook(
			({ session }: { session: string }) =>
				useClaudeLane("abcdefghij", session, "a1", true),
			{ wrapper, initialProps: { session: S } },
		);
		rerender({ session: S2 });
		expect(mocks.subscribe).toHaveBeenCalledTimes(2);
		expect(subscriptions[1]?.input).toMatchObject({ sessionId: S2 });
	});

	it("a lane mounted again under the earlier conversation keeps its rows and subscribes to nothing", () => {
		const first = renderHook(() => useClaudeLane("abcdefghij", S, "a1", true), {
			wrapper,
		});
		act(() => subscriptions[0]?.handlers.onData(snap()));
		first.unmount();
		// the row moved under the divider after /clear: the new tree asks with the earlier session id
		const again = renderHook(
			() => useClaudeLane("abcdefghij", S, "a1", true, true),
			{ wrapper },
		);
		expect(again.result.current.state.items.map((i) => i.id)).toEqual(["x"]);
		expect(again.result.current.state.closed).toBe("session-changed");
		expect(mocks.subscribe).toHaveBeenCalledTimes(1);
		// one that never loaded says so too, without a request
		const empty = renderHook(
			() => useClaudeLane("abcdefghij", S, "a9", true, true),
			{ wrapper },
		);
		expect(empty.result.current.state.closed).toBe("session-changed");
		expect(mocks.subscribe).toHaveBeenCalledTimes(1);
	});

	it("the chat view going to the background (Terminal) pauses the lane and brings it back with a fresh snapshot", () => {
		const { result, rerender } = renderHook(
			({ on }: { on: boolean }) => useClaudeLane("abcdefghij", S, "a1", on),
			{ wrapper, initialProps: { on: true } },
		);
		act(() => subscriptions[0]?.handlers.onData(snap()));
		rerender({ on: false });
		expect(subscriptions[0]?.unsubscribe).toHaveBeenCalledTimes(1);
		expect(result.current.state.items).toHaveLength(1);
		expect(result.current.state.closed).toBeNull();
		rerender({ on: true });
		expect(mocks.subscribe).toHaveBeenCalledTimes(2);
	});

	it("an end by watch-closed is a pause: the lane subscribes again after a delay and keeps its rows", () => {
		vi.useFakeTimers();
		const { result } = renderHook(
			() => useClaudeLane("abcdefghij", S, "a1", true),
			{ wrapper },
		);
		act(() => subscriptions[0]?.handlers.onData(snap()));
		act(() =>
			subscriptions[0]?.handlers.onData({
				type: "lane-closed",
				sessionId: S,
				agentId: "a1",
				reason: "watch-closed",
			}),
		);
		expect(result.current.state.closed).toBeNull();
		expect(result.current.state.items).toHaveLength(1);
		expect(mocks.subscribe).toHaveBeenCalledTimes(1);
		act(() => vi.advanceTimersByTime(1_000));
		expect(mocks.subscribe).toHaveBeenCalledTimes(2);
	});

	it("a lane refused because the watch is not there yet tries again until it is, and the error never sticks", () => {
		vi.useFakeTimers();
		const { result } = renderHook(
			() => useClaudeLane("abcdefghij", S, "a1", true),
			{ wrapper },
		);
		const refuse = () =>
			act(() =>
				subscriptions
					.at(-1)
					?.handlers.onError(new Error("Open the chat view first")),
			);
		refuse();
		expect(result.current.error).toBeNull();
		act(() => vi.advanceTimersByTime(1_000));
		expect(mocks.subscribe).toHaveBeenCalledTimes(2);
		refuse();
		act(() => vi.advanceTimersByTime(2_000));
		expect(mocks.subscribe).toHaveBeenCalledTimes(3);
		refuse();
		// the third failure shows the error, and the next attempt still comes
		expect(result.current.error).toBe("Open the chat view first");
		act(() => vi.advanceTimersByTime(4_000));
		expect(mocks.subscribe).toHaveBeenCalledTimes(4);
		// the watch is back: the snapshot clears it
		act(() => subscriptions.at(-1)?.handlers.onData(snap()));
		expect(result.current.error).toBeNull();
		expect(result.current.state.items).toHaveLength(1);
	});

	it("hide and show: the lane subscribes before the watch is back, is refused, and gets in on the retry", () => {
		vi.useFakeTimers();
		const { result } = renderHook(
			() => useClaudeLane("abcdefghij", S, "a1", true),
			{ wrapper },
		);
		act(() => subscriptions[0]?.handlers.onData(snap()));
		act(() => setVisibility("hidden"));
		act(() => setVisibility("visible"));
		expect(mocks.subscribe).toHaveBeenCalledTimes(2);
		act(() =>
			subscriptions[1]?.handlers.onError(new Error("Open the chat view first")),
		);
		act(() => vi.advanceTimersByTime(1_000));
		expect(mocks.subscribe).toHaveBeenCalledTimes(3);
		act(() => subscriptions[2]?.handlers.onData(snap()));
		expect(result.current.state.items).toHaveLength(1);
		expect(result.current.error).toBeNull();
	});

	it("gives up after many failures in a row, and a wake-up gives it a fresh try", () => {
		vi.useFakeTimers();
		renderHook(() => useClaudeLane("abcdefghij", S, "a1", true), { wrapper });
		for (let i = 0; i < 20; i++) {
			act(() => subscriptions.at(-1)?.handlers.onError(new Error("nope")));
			act(() => vi.advanceTimersByTime(8_000));
		}
		const stopped = mocks.subscribe.mock.calls.length;
		expect(stopped).toBeLessThanOrEqual(14);
		act(() => vi.advanceTimersByTime(60_000));
		expect(mocks.subscribe).toHaveBeenCalledTimes(stopped);
		act(() => setVisibility("hidden"));
		act(() => setVisibility("visible"));
		expect(mocks.subscribe).toHaveBeenCalledTimes(stopped + 1);
	});

	it("shows the error of the stream after a few tries", () => {
		vi.useFakeTimers();
		const { result } = renderHook(
			() => useClaudeLane("abcdefghij", S, "a1", true),
			{ wrapper },
		);
		for (let i = 0; i < 3; i++) {
			act(() =>
				subscriptions.at(-1)?.handlers.onError(new Error("No such agent")),
			);
			act(() => vi.advanceTimersByTime(8_000));
		}
		expect(result.current.error).toBe("No such agent");
	});
});
