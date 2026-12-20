import type { HistoryPage, SnapshotMessage, ViewMessage } from "@neo/server";
import {
	QueryClient,
	QueryClientProvider,
	useQueryClient,
} from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { TRPCClientError } from "@trpc/client";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	subscribe: vi.fn(),
	history: vi.fn(),
	probe: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		terminal: {
			claude: {
				watch: { subscribe: mocks.subscribe },
				history: { query: mocks.history },
				probe: { query: mocks.probe },
			},
		},
	},
}));

import { useClaudeProbe, useClaudeView } from "./useClaudeView";

const A = "11111111-1111-4111-8111-111111111111";

/** An error as the server sends it: a tRPC error that carries a neo code. */
function coded(code: string, message: string): Error {
	return Object.assign(new TRPCClientError(message), {
		data: { neoCode: code },
	});
}

type Handlers = {
	onData: (m: ViewMessage) => void;
	onError: (e: unknown) => void;
};
const subscriptions: Array<{
	input: unknown;
	handlers: Handlers;
	unsubscribe: ReturnType<typeof vi.fn>;
}> = [];

const snapshot = (
	items: SnapshotMessage["items"],
	extra: Partial<SnapshotMessage> = {},
): SnapshotMessage => ({
	type: "snapshot",
	sessionId: A,
	status: {
		state: "idle",
		newerThanTested: false,
		ambiguous: false,
		sender: { kind: "none" },
	},
	summary: {
		turn: "idle",
		queued: [],
		todos: {},
		usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, messages: 0 },
		contextTokens: 0,
		agents: {},
	},
	items,
	olderCursor: null,
	skipped: 0,
	crew: { team: null, tasks: [], needs: [] },
	...extra,
});
const item = (id: string): SnapshotMessage["items"][number] => ({
	id,
	at: "t",
	lane: "main",
	kind: "assistant-text",
	messageId: "m",
	text: id,
});

function setVisibility(state: "visible" | "hidden") {
	Object.defineProperty(document, "visibilityState", {
		value: state,
		configurable: true,
	});
	document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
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
});

function wrapper({ children }: { children: ReactNode }) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe("useClaudeView", () => {
	it("subscribes with the session id and shows the snapshot", () => {
		const { result } = renderHook(() => useClaudeView("abcdefghij", true), {
			wrapper,
		});
		expect(mocks.subscribe).toHaveBeenCalledWith(
			{ id: "abcdefghij" },
			expect.anything(),
		);
		act(() => subscriptions[0]?.handlers.onData(snapshot([item("t1")])));
		expect(result.current.state.items.map((i) => i.id)).toEqual(["t1"]);
		expect(result.current.error).toBeNull();
	});

	it("does not subscribe while disabled and unsubscribes when disabled", () => {
		const { rerender } = renderHook(
			({ on }) => useClaudeView("abcdefghij", on),
			{
				wrapper,
				initialProps: { on: false },
			},
		);
		expect(mocks.subscribe).not.toHaveBeenCalled();
		rerender({ on: true });
		expect(mocks.subscribe).toHaveBeenCalledTimes(1);
		rerender({ on: false });
		expect(subscriptions[0]?.unsubscribe).toHaveBeenCalledTimes(1);
	});

	it("unsubscribes while the page is hidden and subscribes again when it is visible", () => {
		renderHook(() => useClaudeView("abcdefghij", true), { wrapper });
		expect(mocks.subscribe).toHaveBeenCalledTimes(1);
		act(() => setVisibility("hidden"));
		expect(subscriptions[0]?.unsubscribe).toHaveBeenCalledTimes(1);
		act(() => setVisibility("visible"));
		expect(mocks.subscribe).toHaveBeenCalledTimes(2);
		expect(mocks.subscribe).toHaveBeenLastCalledWith(
			{ id: "abcdefghij" },
			expect.anything(),
		);
	});

	it("a snapshot after waking replaces the thread without doubling", () => {
		const { result } = renderHook(() => useClaudeView("abcdefghij", true), {
			wrapper,
		});
		act(() =>
			subscriptions[0]?.handlers.onData(snapshot([item("t1"), item("t2")])),
		);
		act(() => setVisibility("hidden"));
		act(() => setVisibility("visible"));
		act(() =>
			subscriptions[1]?.handlers.onData(
				snapshot([item("t1"), item("t2"), item("t3")]),
			),
		);
		expect(result.current.state.items.map((i) => i.id)).toEqual([
			"t1",
			"t2",
			"t3",
		]);
	});

	it("shows the error of the subscription", () => {
		const { result } = renderHook(() => useClaudeView("abcdefghij", true), {
			wrapper,
		});
		act(() =>
			subscriptions[0]?.handlers.onError(
				coded("CONFLICT", "Too many chat views are open."),
			),
		);
		expect(result.current.error).toBe("Too many chat views are open.");
	});

	it("loadOlder asks for the cursor of the state and merges the page", async () => {
		const page: HistoryPage = {
			sessionId: A,
			items: [item("t0")],
			cursor: null,
			omitted: 0,
		};
		mocks.history.mockResolvedValue(page);
		const { result } = renderHook(() => useClaudeView("abcdefghij", true), {
			wrapper,
		});
		act(() =>
			subscriptions[0]?.handlers.onData(
				snapshot([item("t1")], { olderCursor: "m:x" }),
			),
		);
		await act(async () => {
			await result.current.loadOlder();
		});
		expect(mocks.history).toHaveBeenCalledWith({
			id: "abcdefghij",
			sessionId: A,
			cursor: "m:x",
		});
		expect(result.current.state.items.map((i) => i.id)).toEqual(["t0", "t1"]);
		expect(result.current.state.olderCursor).toBeNull();
		expect(result.current.loadingOlder).toBe(false);
	});

	it("drops an older page that arrives after a new snapshot moved the cursor", async () => {
		let resolve: (page: HistoryPage) => void = () => {};
		mocks.history.mockReturnValue(
			new Promise<HistoryPage>((r) => {
				resolve = r;
			}),
		);
		const { result } = renderHook(() => useClaudeView("abcdefghij", true), {
			wrapper,
		});
		act(() =>
			subscriptions[0]?.handlers.onData(
				snapshot([item("t5")], { olderCursor: "m:t5" }),
			),
		);
		let pending: Promise<void> = Promise.resolve();
		act(() => {
			pending = result.current.loadOlder();
		});
		act(() =>
			subscriptions[0]?.handlers.onData(
				snapshot([item("t5"), item("t6")], { olderCursor: "f:900" }),
			),
		);
		await act(async () => {
			resolve({ sessionId: A, items: [item("t1")], cursor: null, omitted: 0 });
			await pending;
		});
		expect(result.current.state.items.map((i) => i.id)).toEqual(["t5", "t6"]);
		expect(result.current.state.olderCursor).toBe("f:900");
	});

	it("a failed older page shows its error for a few seconds, not for good", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			mocks.history.mockRejectedValue(new Error("The conversation changed"));
			const { result } = renderHook(() => useClaudeView("abcdefghij", true), {
				wrapper,
			});
			act(() =>
				subscriptions[0]?.handlers.onData(
					snapshot([item("a")], { olderCursor: "f:10" }),
				),
			);
			await act(async () => {
				await result.current.loadOlder();
			});
			expect(result.current.historyError).toBe("The conversation changed");
			expect(result.current.error).toBeNull();
			act(() => {
				vi.advanceTimersByTime(7_000);
			});
			expect(result.current.historyError).toBe("The conversation changed");
			act(() => {
				vi.advanceTimersByTime(1_500);
			});
			expect(result.current.historyError).toBeNull();
			// and a new snapshot clears it at once
			await act(async () => {
				await result.current.loadOlder();
			});
			expect(result.current.historyError).toBe("The conversation changed");
			act(() =>
				subscriptions[0]?.handlers.onData(
					snapshot([item("a")], { olderCursor: "f:10" }),
				),
			);
			expect(result.current.historyError).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("loadOlder does nothing without a cursor", async () => {
		const { result } = renderHook(() => useClaudeView("abcdefghij", true), {
			wrapper,
		});
		act(() => subscriptions[0]?.handlers.onData(snapshot([item("t1")])));
		await act(async () => {
			await result.current.loadOlder();
		});
		expect(mocks.history).not.toHaveBeenCalled();
	});
});

describe("reconnecting", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("retries after a server error with backoff and at once when back online", () => {
		const { result } = renderHook(() => useClaudeView("abcdefghij", true), {
			wrapper,
		});
		act(() => subscriptions[0]?.handlers.onError(coded("INTERNAL", "boom")));
		expect(result.current.reconnecting).toBe(true);
		expect(mocks.subscribe).toHaveBeenCalledTimes(1);
		act(() => {
			vi.advanceTimersByTime(999);
		});
		expect(mocks.subscribe).toHaveBeenCalledTimes(1);
		act(() => {
			vi.advanceTimersByTime(1);
		});
		expect(mocks.subscribe).toHaveBeenCalledTimes(2);
		expect(subscriptions[0]?.unsubscribe).toHaveBeenCalledTimes(1);
		// the second failure waits 2 s
		act(() => subscriptions[1]?.handlers.onError(coded("INTERNAL", "boom")));
		act(() => {
			vi.advanceTimersByTime(1_999);
		});
		expect(mocks.subscribe).toHaveBeenCalledTimes(2);
		act(() => {
			vi.advanceTimersByTime(1);
		});
		expect(mocks.subscribe).toHaveBeenCalledTimes(3);
		// back online: no waiting
		act(() => subscriptions[2]?.handlers.onError(coded("INTERNAL", "boom")));
		act(() => {
			window.dispatchEvent(new Event("online"));
		});
		expect(mocks.subscribe).toHaveBeenCalledTimes(4);
		// the first message resets the wait and the flag
		act(() => subscriptions[3]?.handlers.onData(snapshot([item("t1")])));
		expect(result.current.reconnecting).toBe(false);
		expect(result.current.error).toBeNull();
		act(() => subscriptions[3]?.handlers.onError(coded("INTERNAL", "boom")));
		act(() => {
			vi.advanceTimersByTime(1_000);
		});
		expect(mocks.subscribe).toHaveBeenCalledTimes(5);
	});

	it("waits at most 30 s", () => {
		renderHook(() => useClaudeView("abcdefghij", true), { wrapper });
		let calls = 1;
		for (const wait of [1_000, 2_000, 5_000, 10_000, 30_000, 30_000]) {
			act(() =>
				subscriptions[calls - 1]?.handlers.onError(coded("INTERNAL", "x")),
			);
			act(() => {
				vi.advanceTimersByTime(wait - 1);
			});
			expect(mocks.subscribe).toHaveBeenCalledTimes(calls);
			act(() => {
				vi.advanceTimersByTime(1);
			});
			calls++;
			expect(mocks.subscribe).toHaveBeenCalledTimes(calls);
		}
	});

	it("does not retry an auth or refusal error", () => {
		const { result } = renderHook(() => useClaudeView("abcdefghij", true), {
			wrapper,
		});
		for (const code of [
			"FORBIDDEN",
			"CONFLICT",
			"NOT_FOUND",
			"UNAUTHENTICATED",
		]) {
			act(() =>
				subscriptions.at(-1)?.handlers.onError(coded(code, `no ${code}`)),
			);
			expect(result.current.error).toBe(`no ${code}`);
			expect(result.current.reconnecting).toBe(false);
			act(() => {
				vi.advanceTimersByTime(60_000);
			});
		}
		expect(mocks.subscribe).toHaveBeenCalledTimes(1);
	});

	it("does not retry while the page is hidden or the view is disabled", () => {
		const { rerender } = renderHook(
			({ on }) => useClaudeView("abcdefghij", on),
			{ wrapper, initialProps: { on: true } },
		);
		act(() => subscriptions[0]?.handlers.onError(coded("INTERNAL", "x")));
		act(() => setVisibility("hidden"));
		act(() => {
			vi.advanceTimersByTime(60_000);
			window.dispatchEvent(new Event("online"));
		});
		expect(mocks.subscribe).toHaveBeenCalledTimes(1);
		act(() => setVisibility("visible"));
		expect(mocks.subscribe).toHaveBeenCalledTimes(2);
		act(() => subscriptions[1]?.handlers.onError(coded("INTERNAL", "x")));
		rerender({ on: false });
		act(() => {
			vi.advanceTimersByTime(60_000);
		});
		expect(mocks.subscribe).toHaveBeenCalledTimes(2);
	});
});

describe("paging older rows", () => {
	it("skips pages that bring nothing new, up to five", async () => {
		const known = [item("t5"), item("t6")];
		const answers: HistoryPage[] = [
			{ sessionId: A, items: [known[0] as never], cursor: "m:a", omitted: 0 },
			{ sessionId: A, items: [known[1] as never], cursor: "m:b", omitted: 0 },
			{ sessionId: A, items: [], cursor: "m:c", omitted: 0 },
			{ sessionId: A, items: [item("t4")], cursor: "m:d", omitted: 0 },
		];
		mocks.history.mockImplementation(async () => answers.shift());
		const { result } = renderHook(() => useClaudeView("abcdefghij", true), {
			wrapper,
		});
		act(() =>
			subscriptions[0]?.handlers.onData(
				snapshot(known, { olderCursor: "m:t5" }),
			),
		);
		await act(async () => {
			await result.current.loadOlder();
		});
		expect(mocks.history).toHaveBeenCalledTimes(4);
		expect(mocks.history.mock.calls.map((c) => c[0].cursor)).toEqual([
			"m:t5",
			"m:a",
			"m:b",
			"m:c",
		]);
		expect(result.current.state.items.map((i) => i.id)).toEqual([
			"t4",
			"t5",
			"t6",
		]);
		expect(result.current.state.olderCursor).toBe("m:d");
	});

	it("reads at most five empty pages per press", async () => {
		mocks.history.mockImplementation(async () => ({
			sessionId: A,
			items: [],
			cursor: "m:more",
			omitted: 0,
		}));
		const { result } = renderHook(() => useClaudeView("abcdefghij", true), {
			wrapper,
		});
		act(() =>
			subscriptions[0]?.handlers.onData(
				snapshot([item("t5")], { olderCursor: "m:t5" }),
			),
		);
		await act(async () => {
			await result.current.loadOlder();
		});
		expect(mocks.history).toHaveBeenCalledTimes(5);
	});
});

describe("useClaudeProbe", () => {
	it("says present and the state, and nothing while disabled or failing", async () => {
		mocks.probe.mockResolvedValue({ present: true, state: "busy" });
		const { result } = renderHook(() => useClaudeProbe("abcdefghij", true), {
			wrapper,
		});
		expect(result.current).toEqual({ present: false, state: null });
		await waitFor(() =>
			expect(result.current).toEqual({ present: true, state: "busy" }),
		);
		expect(mocks.probe).toHaveBeenCalledWith({ id: "abcdefghij" });
		mocks.probe.mockClear();
		renderHook(() => useClaudeProbe("abcdefghij", false), { wrapper });
		expect(mocks.probe).not.toHaveBeenCalled();
		mocks.probe.mockRejectedValue(new Error("forbidden"));
		const failing = renderHook(() => useClaudeProbe("other12345", true), {
			wrapper,
		});
		await waitFor(() =>
			expect(mocks.probe).toHaveBeenCalledWith({ id: "other12345" }),
		);
		expect(failing.result.current).toEqual({ present: false, state: null });
	});

	it("stays present while the machine is unreachable and goes only on a definitive none", async () => {
		mocks.probe.mockResolvedValue({ present: true, state: "idle" });
		const { result } = renderHook(
			() => ({
				probe: useClaudeProbe("abcdefghij", true),
				client: useQueryClient(),
			}),
			{ wrapper },
		);
		await waitFor(() => expect(result.current.probe.present).toBe(true));
		mocks.probe.mockResolvedValue({ present: false, state: "unreachable" });
		await act(() => result.current.client.refetchQueries());
		await waitFor(() =>
			expect(result.current.probe).toEqual({
				present: true,
				state: "unreachable",
			}),
		);
		const calls = mocks.probe.mock.calls.length;
		mocks.probe.mockRejectedValue(new Error("network"));
		await act(() => result.current.client.refetchQueries());
		await waitFor(() => expect(mocks.probe.mock.calls.length).toBe(calls + 1));
		expect(result.current.probe.present).toBe(true);
		mocks.probe.mockResolvedValue({ present: false, state: "none" });
		await act(() => result.current.client.refetchQueries());
		await waitFor(() =>
			expect(result.current.probe).toEqual({ present: false, state: "none" }),
		);
	});

	it("is not present once disabled, whatever it saw before", async () => {
		mocks.probe.mockResolvedValue({ present: true, state: "idle" });
		const { result, rerender } = renderHook(
			({ on }: { on: boolean }) => useClaudeProbe("abcdefghij", on),
			{ wrapper, initialProps: { on: true } },
		);
		await waitFor(() => expect(result.current.present).toBe(true));
		rerender({ on: false });
		expect(result.current).toEqual({ present: false, state: null });
	});
});
