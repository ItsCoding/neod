import { DeadlineError, within, withinOrLate } from "../storage/browse.js";

// The file calls of the backup writer that hit their deadline and have not come back. A hung NFS server blocks a thread of
// the pool for every such call, and the whole server shares that pool, so they are counted across runs (backup.ts decides
// what follows). Each one remembers what it was working on: that page and those files are left alone until it is back,
// because a call that comes back late still does its work (a rename, an unlink).

/** At this many calls out, a run ends and no new one starts until one of them is back. */
export const MAX_UNANSWERED = 3;

/** A file call that did not come back within the deadline. `back` resolves when it does, whichever way. */
export class Unanswered extends Error {
	constructor(readonly back: Promise<void>) {
		super("A file of the notes storage did not answer in time");
	}
}

export function createUnanswered(deadlineMs: number) {
	const out = new Set<{ keys: string[] }>();
	/** What the calls made from now on are working on (runs are one at a time, and so are their pages). */
	let working: string[] = [];

	const giveUp = (call: Promise<unknown>, keys: string[]): Unanswered => {
		const entry = { keys };
		out.add(entry);
		const gone = () => {
			out.delete(entry);
		};
		return new Unanswered(call.then(gone, gone));
	};
	const counted = <T>(
		call: Promise<unknown>,
		bounded: Promise<T>,
	): Promise<T> => {
		const keys = working;
		return bounded.catch((error) => {
			throw error instanceof DeadlineError ? giveUp(call, keys) : error;
		});
	};

	return {
		count: () => out.size,
		/** Whether a call that is still out was working on one of these. */
		holds: (keys: string[]) =>
			[...out].some((entry) => entry.keys.some((k) => keys.includes(k))),
		workOn(keys: string[]) {
			working = keys;
		},
		/** One more thing the calls from now on are working on. */
		also(key: string) {
			working = [...working, key];
		},
		/** A file call under the deadline. */
		io: <T>(call: Promise<T>): Promise<T> =>
			counted(call, within(call, deadlineMs)),
		/** The same for a call that hands back something to close (see `withinOrLate`). */
		ioLate: <T>(call: Promise<T>, late: (value: T) => unknown): Promise<T> =>
			counted(call, withinOrLate(call, deadlineMs, late)),
	};
}
