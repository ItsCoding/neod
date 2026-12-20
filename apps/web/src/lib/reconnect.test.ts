import { observable } from "@trpc/server/observable";
import { describe, expect, it, vi } from "vitest";
import { reconnectLink, reconnectLive } from "./trpc";

type Seat = {
	emit: (value: unknown) => void;
	complete: () => void;
	fail: (error: Error) => void;
	closed: boolean;
};

/** A stand-in for the rest of the chain: every subscription it is asked for is a seat the test can speak from. */
function fakeChain() {
	const seats: Seat[] = [];
	const next = vi.fn(() =>
		observable((observer) => {
			const seat: Seat = {
				emit: (value) => observer.next({ result: { data: value } } as never),
				complete: () => observer.complete(),
				fail: (error) => observer.error(error as never),
				closed: false,
			};
			seats.push(seat);
			return () => {
				seat.closed = true;
			};
		}),
	);
	const run = (type: "subscription" | "query") =>
		(
			reconnectLink as unknown as (o: unknown) => (a: unknown) => {
				subscribe: (o: object) => { unsubscribe: () => void };
			}
		)({})({ op: { type, path: "metrics.live" }, next });
	return { seats, next, run };
}

function listen() {
	return {
		values: [] as unknown[],
		completed: 0,
		errors: [] as unknown[],
		observer: undefined as never as object,
	};
}

function observe(chain: ReturnType<typeof fakeChain>, type = "subscription") {
	const heard = listen();
	const subscription = chain.run(type as "subscription").subscribe({
		next: (value: unknown) => heard.values.push(value),
		complete: () => {
			heard.completed += 1;
		},
		error: (error: unknown) => heard.errors.push(error),
	});
	return { heard, subscription };
}

describe("reconnectLink and reconnectLive", () => {
	it("passes a query straight through", () => {
		const chain = fakeChain();
		const { heard } = observe(chain, "query");
		chain.seats[0]?.emit(1);
		chain.seats[0]?.complete();
		expect(heard.values).toHaveLength(1);
		expect(heard.completed).toBe(1);
		expect(chain.next).toHaveBeenCalledTimes(1);
	});

	it("passes a subscription's data, its own end and its errors through", () => {
		const chain = fakeChain();
		const a = observe(chain);
		chain.seats[0]?.emit("x");
		expect(a.heard.values).toHaveLength(1);
		chain.seats[0]?.complete();
		expect(a.heard.completed).toBe(1);

		const b = observe(chain);
		chain.seats[1]?.fail(new Error("boom"));
		expect(b.heard.errors).toHaveLength(1);
		expect(chain.next).toHaveBeenCalledTimes(2);
	});

	it("opens a subscription again, unseen, after reconnectLive closed the socket under it", async () => {
		const chain = fakeChain();
		const { heard, subscription } = observe(chain);
		const done = reconnectLive();
		// Closing the socket ends the subscription with a plain completion.
		chain.seats[0]?.complete();
		await done;
		expect(chain.next).toHaveBeenCalledTimes(2);
		// The page heard no end, and the new seat feeds the same listener.
		expect(heard.completed).toBe(0);
		chain.seats[1]?.emit("fresh");
		expect(heard.values).toHaveLength(1);
		// An end of the new subscription is a real end again.
		chain.seats[1]?.complete();
		expect(heard.completed).toBe(1);
		subscription.unsubscribe();
	});

	it("does not open again one that was dropped while it waited", async () => {
		const chain = fakeChain();
		const { subscription } = observe(chain);
		const done = reconnectLive();
		chain.seats[0]?.complete();
		subscription.unsubscribe();
		await done;
		expect(chain.next).toHaveBeenCalledTimes(1);
	});

	it("closes the new seat when the page leaves", async () => {
		const chain = fakeChain();
		const { subscription } = observe(chain);
		const done = reconnectLive();
		chain.seats[0]?.complete();
		await done;
		subscription.unsubscribe();
		expect(chain.seats[1]?.closed).toBe(true);
	});
});
