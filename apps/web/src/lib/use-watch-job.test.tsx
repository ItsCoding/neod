import type { JobView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useRefreshWhenDone, useWatchJob } from "./use-watch-job";

type Handlers = {
	onData: (view: JobView) => void;
	onError: (error: unknown) => void;
};

const mocks = vi.hoisted(() => {
	const subscriptions: Array<{
		input: { id: string };
		handlers: Handlers;
		unsubscribe: ReturnType<typeof vi.fn>;
	}> = [];
	return {
		subscriptions,
		subscribe: vi.fn((input: { id: string }, handlers: Handlers) => {
			const unsubscribe = vi.fn();
			subscriptions.push({ input, handlers, unsubscribe });
			return { unsubscribe };
		}),
	};
});
vi.mock("@/lib/trpc", () => ({
	trpcClient: { jobs: { watch: { subscribe: mocks.subscribe } } },
}));

const view = (over: Partial<JobView> = {}): JobView => ({
	id: "job-1",
	kind: "disk.scan",
	state: "running",
	progress: 10,
	message: "Scanning",
	steps: [],
	target: null,
	createdAt: 1,
	updatedAt: 1,
	result: null,
	...over,
});

function setup(
	jobId: string | null,
	options?: Parameters<typeof useWatchJob>[1],
) {
	const client = new QueryClient();
	const invalidate = vi.spyOn(client, "invalidateQueries");
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{children}</QueryClientProvider>
	);
	const hook = renderHook(
		({ id }: { id: string | null }) => useWatchJob(id, options),
		{ wrapper, initialProps: { id: jobId } },
	);
	return { ...hook, invalidate };
}

describe("useWatchJob", () => {
	beforeEach(() => {
		mocks.subscriptions.length = 0;
		mocks.subscribe.mockClear();
	});

	it("a final view delivered again (the feed reopened after the tab was hidden) does not run onDone or the invalidations twice", () => {
		const onDone = vi.fn();
		const { invalidate } = setup("job-again", {
			invalidate: [["disk"]],
			onDone,
		});
		const first = mocks.subscriptions.at(-1);
		act(() =>
			first?.handlers.onData(view({ id: "job-again", state: "succeeded" })),
		);
		expect(onDone).toHaveBeenCalledTimes(1);
		act(() =>
			first?.handlers.onData(view({ id: "job-again", state: "succeeded" })),
		);
		expect(onDone).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledTimes(1);
	});

	it("watches nothing without a job id", () => {
		const { result } = setup(null);
		expect(mocks.subscribe).not.toHaveBeenCalled();
		expect(result.current).toMatchObject({
			job: null,
			done: false,
			linkError: null,
		});
	});

	it("shows every view of the job as it arrives and does not invalidate before the end", () => {
		const { result, invalidate } = setup("job-1", {
			invalidate: [["disk"]],
		});
		expect(mocks.subscribe).toHaveBeenCalledTimes(1);
		act(() => mocks.subscriptions[0]?.handlers.onData(view()));
		expect(result.current.job?.progress).toBe(10);
		act(() => mocks.subscriptions[0]?.handlers.onData(view({ progress: 60 })));
		expect(result.current.job?.progress).toBe(60);
		expect(result.current.done).toBe(false);
		expect(invalidate).not.toHaveBeenCalled();
	});

	it.each(["succeeded", "failed", "cancelled", "interrupted"] as const)(
		"a job that ends as %s invalidates the given queries once and calls onDone",
		(state) => {
			const onDone = vi.fn();
			const { result, invalidate } = setup("job-1", {
				invalidate: [["disk"], ["other", 1]],
				onDone,
			});
			act(() => mocks.subscriptions[0]?.handlers.onData(view()));
			act(() =>
				mocks.subscriptions[0]?.handlers.onData(
					view({ state, message: "ended" }),
				),
			);
			expect(result.current.done).toBe(true);
			expect(invalidate).toHaveBeenCalledTimes(2);
			expect(invalidate).toHaveBeenCalledWith({ queryKey: ["disk"] });
			expect(invalidate).toHaveBeenCalledWith({ queryKey: ["other", 1] });
			expect(onDone).toHaveBeenCalledTimes(1);
			expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ state }));
		},
	);

	it("two components that watch the same job share one subscription", () => {
		const client = new QueryClient();
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		);
		const a = renderHook(() => useWatchJob("job-1"), { wrapper });
		const b = renderHook(() => useWatchJob("job-1"), { wrapper });
		expect(mocks.subscribe).toHaveBeenCalledTimes(1);
		act(() => mocks.subscriptions[0]?.handlers.onData(view({ progress: 42 })));
		expect(a.result.current.job?.progress).toBe(42);
		expect(b.result.current.job?.progress).toBe(42);
	});

	it("a broken link is reported and the last view stays; the next view clears it", () => {
		const { result } = setup("job-1");
		act(() => mocks.subscriptions[0]?.handlers.onData(view()));
		act(() => mocks.subscriptions[0]?.handlers.onError(new Error("gone")));
		expect(result.current.linkError).toBe("gone");
		expect(result.current.job?.progress).toBe(10);
		act(() => mocks.subscriptions[0]?.handlers.onData(view({ progress: 20 })));
		expect(result.current.linkError).toBeNull();
	});

	it("another job id starts another subscription and the old one is closed", async () => {
		const { rerender } = setup("job-1");
		rerender({ id: "job-2" });
		await act(async () => {
			await Promise.resolve();
		});
		expect(mocks.subscribe).toHaveBeenCalledTimes(2);
		expect(mocks.subscriptions[0]?.unsubscribe).toHaveBeenCalled();
		expect(mocks.subscriptions[1]?.input).toEqual({ id: "job-2" });
	});

	it("unmounting closes the subscription", async () => {
		const { unmount } = setup("job-1");
		unmount();
		await act(async () => {
			await Promise.resolve();
		});
		expect(mocks.subscriptions[0]?.unsubscribe).toHaveBeenCalled();
	});
});

describe("useRefreshWhenDone", () => {
	it("invalidates the keys when busy falls from true to false, not before and not on mount", () => {
		const client = new QueryClient();
		const invalidate = vi.spyOn(client, "invalidateQueries");
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		);
		const { rerender } = renderHook(
			({ busy }: { busy: boolean }) =>
				useRefreshWhenDone(busy, [["a"], ["b", 1]]),
			{ wrapper, initialProps: { busy: false } },
		);
		expect(invalidate).not.toHaveBeenCalled();
		rerender({ busy: true });
		expect(invalidate).not.toHaveBeenCalled();
		rerender({ busy: false });
		expect(invalidate).toHaveBeenCalledTimes(2);
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["a"] });
		rerender({ busy: false });
		expect(invalidate).toHaveBeenCalledTimes(2);
	});
});
