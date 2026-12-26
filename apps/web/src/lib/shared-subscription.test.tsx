import { act, render, renderHook, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allowedMore } from "./allowed-more";
import {
	openSharedSubscriptions,
	SUSPEND_AFTER_MS,
	useSharedSubscription,
} from "./shared-subscription";

/** A fake subscription source: counts starts and stops, and lets the test push events. */
function fakeSource() {
	const started = vi.fn();
	const stopped = vi.fn();
	let push: (update: number | ((n: number) => number)) => void = () => {};
	const start = (set: typeof push) => {
		started();
		push = set;
		return () => stopped();
	};
	return {
		start,
		started,
		stopped,
		push: (update: number | ((n: number) => number)) => push(update),
	};
}

function Consumer({
	name,
	start,
}: {
	name: string;
	start: ReturnType<typeof fakeSource>["start"];
}) {
	const value = useSharedSubscription("k4", start, 0);
	return (
		<p>
			{name}:{value}
		</p>
	);
}

const flush = () => act(async () => void (await Promise.resolve()));

describe("useSharedSubscription", () => {
	it("two consumers share one subscription; the last one to unmount stops it", async () => {
		const source = fakeSource();
		const a = renderHook(() => useSharedSubscription("k1", source.start, 0));
		const b = renderHook(() => useSharedSubscription("k1", source.start, 0));
		expect(source.started).toHaveBeenCalledTimes(1);

		a.unmount();
		await flush();
		expect(source.stopped).not.toHaveBeenCalled();

		b.unmount();
		await flush();
		expect(source.stopped).toHaveBeenCalledTimes(1);
		expect(openSharedSubscriptions()).not.toContain("k1");
	});

	it("starts a refused feed again, once, when this network may do more", async () => {
		const stopped = vi.fn();
		let refuse: () => void = () => {};
		const start = vi.fn((_set: unknown, refused: () => void) => {
			refuse = refused;
			return stopped;
		});
		const view = renderHook(() => useSharedSubscription("k-refused", start, 0));
		act(() => allowedMore());
		expect(start).toHaveBeenCalledTimes(1);
		refuse();
		act(() => allowedMore());
		expect(stopped).toHaveBeenCalledTimes(1);
		expect(start).toHaveBeenCalledTimes(2);
		act(() => allowedMore());
		expect(start).toHaveBeenCalledTimes(2);
		// nothing is left waiting once nobody listens
		refuse();
		view.unmount();
		await flush();
		act(() => allowedMore());
		expect(start).toHaveBeenCalledTimes(2);
	});

	it("fans the state out to every consumer, and a late consumer sees the current state at once", () => {
		const source = fakeSource();
		const a = renderHook(() => useSharedSubscription("k2", source.start, 0));
		act(() => source.push(5));
		expect(a.result.current).toBe(5);

		const b = renderHook(() => useSharedSubscription("k2", source.start, 0));
		expect(b.result.current).toBe(5);

		act(() => source.push((n) => n + 1));
		expect(a.result.current).toBe(6);
		expect(b.result.current).toBe(6);
		expect(source.started).toHaveBeenCalledTimes(1);
		a.unmount();
		b.unmount();
	});

	it("different keys are different subscriptions", async () => {
		const one = fakeSource();
		const two = fakeSource();
		const a = renderHook(() => useSharedSubscription("k3a", one.start, 0));
		const b = renderHook(() => useSharedSubscription("k3b", two.start, 0));
		expect(one.started).toHaveBeenCalledTimes(1);
		expect(two.started).toHaveBeenCalledTimes(1);
		a.unmount();
		b.unmount();
		await flush();
		expect(one.stopped).toHaveBeenCalledTimes(1);
		expect(two.stopped).toHaveBeenCalledTimes(1);
	});

	it("a consumer that replaces another in the same commit keeps the subscription open", async () => {
		const source = fakeSource();
		const { rerender } = render(
			<Consumer key="list" name="list" start={source.start} />,
		);
		act(() => source.push(3));
		// List page to detail page: one unmounts, the other mounts in the same commit, same subscription key.
		rerender(<Consumer key="detail" name="detail" start={source.start} />);
		await flush();
		expect(screen.getByText("detail:3")).toBeTruthy();
		expect(source.started).toHaveBeenCalledTimes(1);
		expect(source.stopped).not.toHaveBeenCalled();
	});

	it("StrictMode's mount-unmount-mount does not reopen the subscription", async () => {
		const source = fakeSource();
		const { unmount } = renderHook(
			() => useSharedSubscription("k5", source.start, 0),
			{ wrapper: StrictMode },
		);
		await flush();
		expect(source.started).toHaveBeenCalledTimes(1);
		expect(source.stopped).not.toHaveBeenCalled();
		unmount();
		await flush();
		expect(source.stopped).toHaveBeenCalledTimes(1);
	});

	it("after everyone has left, the next consumer starts again from the initial state", async () => {
		const source = fakeSource();
		const a = renderHook(() => useSharedSubscription("k6", source.start, 0));
		act(() => source.push(9));
		a.unmount();
		await flush();

		const b = renderHook(() => useSharedSubscription("k6", source.start, 0));
		expect(b.result.current).toBe(0);
		expect(source.started).toHaveBeenCalledTimes(2);
		b.unmount();
		await flush();
	});

	it("an event delivered synchronously from start is not lost", () => {
		const { result, unmount } = renderHook(() =>
			useSharedSubscription<number>(
				"k7",
				(set) => {
					set(42);
					return () => {};
				},
				0,
			),
		);
		expect(result.current).toBe(42);
		unmount();
	});
});

describe("useSharedSubscription in a hidden page", () => {
	let visibility: "visible" | "hidden" = "visible";
	const setVisibility = async (next: "visible" | "hidden") => {
		visibility = next;
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		await flush();
	};
	/** Hidden past the grace period. */
	const hide = async () => {
		await setVisibility("hidden");
		await act(async () => {
			vi.advanceTimersByTime(SUSPEND_AFTER_MS);
		});
	};
	beforeEach(() => {
		visibility = "visible";
		vi.useFakeTimers();
		vi.spyOn(document, "visibilityState", "get").mockImplementation(
			() => visibility,
		);
	});
	afterEach(async () => {
		await setVisibility("visible");
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("keeps every subscription through a quick look at another tab", async () => {
		const source = fakeSource();
		const view = renderHook(() =>
			useSharedSubscription("k-quick", source.start, 0),
		);
		await setVisibility("hidden");
		await act(async () => {
			vi.advanceTimersByTime(SUSPEND_AFTER_MS - 1000);
		});
		await setVisibility("visible");
		await act(async () => {
			vi.advanceTimersByTime(SUSPEND_AFTER_MS * 3);
		});
		expect(source.stopped).not.toHaveBeenCalled();
		expect(source.started).toHaveBeenCalledTimes(1);
		view.unmount();
	});

	it("one feed that cannot start does not leave the others closed", async () => {
		const bad = vi
			.fn<(set: unknown) => () => void>()
			.mockReturnValueOnce(() => {})
			.mockImplementationOnce(() => {
				throw new Error("cannot start");
			});
		const good = fakeSource();
		const a = renderHook(() => useSharedSubscription("k-bad", bad, 0));
		const b = renderHook(() => useSharedSubscription("k-good", good.start, 0));
		await hide();
		await setVisibility("visible");
		expect(good.started).toHaveBeenCalledTimes(2);
		a.unmount();
		b.unmount();
	});

	it("closes the subscription while hidden, keeps the state, and opens a new one when visible", async () => {
		const source = fakeSource();
		const view = renderHook(() =>
			useSharedSubscription("k-hidden", source.start, 0),
		);
		act(() => source.push(3));
		await hide();
		expect(source.stopped).toHaveBeenCalledTimes(1);
		expect(view.result.current).toBe(3);
		await setVisibility("visible");
		expect(source.started).toHaveBeenCalledTimes(2);
		expect(view.result.current).toBe(3);
		act(() => source.push(4));
		expect(view.result.current).toBe(4);
		view.unmount();
		await flush();
		expect(source.stopped).toHaveBeenCalledTimes(2);
	});

	it("a consumer that joins while hidden starts nothing until the page is visible", async () => {
		await hide();
		const source = fakeSource();
		const view = renderHook(() =>
			useSharedSubscription("k-late", source.start, 7),
		);
		expect(source.started).not.toHaveBeenCalled();
		expect(view.result.current).toBe(7);
		await setVisibility("visible");
		expect(source.started).toHaveBeenCalledTimes(1);
		view.unmount();
		await flush();
		expect(source.stopped).toHaveBeenCalledTimes(1);
	});

	it("the last consumer leaving while hidden does not stop twice", async () => {
		const source = fakeSource();
		const view = renderHook(() =>
			useSharedSubscription("k-leave", source.start, 0),
		);
		await hide();
		view.unmount();
		await flush();
		expect(source.stopped).toHaveBeenCalledTimes(1);
		expect(openSharedSubscriptions()).not.toContain("k-leave");
		await setVisibility("visible");
		expect(source.started).toHaveBeenCalledTimes(1);
	});
});
