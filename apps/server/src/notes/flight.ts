import { DeadlineError } from "../storage/browse.js";

// A hung NFS server blocks every file system call on its share, and `within()` can give up on the promise but not free the
// libuv thread that is stuck in the call. Four stuck threads stall everything else in neo that uses the pool (static files,
// the file browser, async crypto, DNS, login). So a call that touches the share is made once at a time: while the last one has
// not come back, a new caller shares its answer for as long as the deadline allows, and after that fails at once without
// asking the file system again.

export interface SingleFlight {
	/** Runs `fn`, or joins the run that is still going. A run that is older than the deadline is "not answering": fails at once. */
	run<T>(fn: () => Promise<T>): Promise<T>;
	/** Whether a call is outstanding (tests, status). */
	busy(): boolean;
}

export function createSingleFlight(
	deadlineMs: number,
	now: () => number = () => Date.now(),
): SingleFlight {
	let current: { promise: Promise<unknown>; at: number } | null = null;

	const bounded = <T>(promise: Promise<T>, ms: number): Promise<T> =>
		new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new DeadlineError("deadline")), ms);
			promise.then(
				(value) => {
					clearTimeout(timer);
					resolve(value);
				},
				(error) => {
					clearTimeout(timer);
					reject(error);
				},
			);
		});

	return {
		busy: () => current !== null,
		run<T>(fn: () => Promise<T>): Promise<T> {
			if (current !== null) {
				const waited = now() - current.at;
				if (waited >= deadlineMs)
					return Promise.reject(new DeadlineError("still waiting"));
				return bounded(current.promise as Promise<T>, deadlineMs - waited);
			}
			let promise: Promise<T>;
			try {
				promise = fn();
			} catch (error) {
				return Promise.reject(error);
			}
			const mine = { promise: promise as Promise<unknown>, at: now() };
			current = mine;
			// Released when the call really settles, not when the deadline passes.
			const release = () => {
				if (current === mine) current = null;
			};
			promise.then(release, release);
			return bounded(promise, deadlineMs);
		},
	};
}

/** One single-flight per key (a storage root), made on first use. */
export function createFlights(
	deadlineMs: number,
	now: () => number = () => Date.now(),
): (key: string) => SingleFlight {
	const flights = new Map<string, SingleFlight>();
	return (key) => {
		let flight = flights.get(key);
		if (!flight) {
			flight = createSingleFlight(deadlineMs, now);
			flights.set(key, flight);
		}
		return flight;
	};
}
