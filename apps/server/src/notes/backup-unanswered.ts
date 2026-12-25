import { DeadlineError, within, withinOrLate } from "../storage/browse.js";

// The file calls of the backup writer that hit their deadline and have not come back. A hung NFS server blocks a thread of
// the pool for every such call, and the whole server shares that pool, so they are counted across runs (backup.ts decides
// what follows). Each one remembers what it was working on: that page and those files are left alone until it is back,
// because a call that comes back late still does its work (a rename, an unlink).

/** At this many calls out, a run ends and no new one starts until one of them is back. */
export const MAX_UNANSWERED = 3;

/** What a call is working on, and where: another storage chosen later has files of the same names. */
export interface Work {
	/** Which storage (`on`). */
	storage: string;
	/** The words for it in a message. */
	place: string;
	keys: string[];
}

/** A file call that did not come back within the deadline. `back` resolves when it does, whichever way. */
export class Unanswered extends Error {
	constructor(
		readonly back: Promise<void>,
		/** What it was working on, for the calls that tidy up after it. */
		readonly work: Work,
	) {
		super("A file of the notes storage did not answer in time");
	}
}

export function createUnanswered(deadlineMs: number) {
	const out = new Set<Work>();
	/** What the calls made from now on are working on (runs are one at a time, and so are their pages). */
	let current: Work = { storage: "", place: "", keys: [] };

	const giveUp = (call: Promise<unknown>, work: Work): Unanswered => {
		// a copy: two calls of the same work are two entries, each removed by its own call
		const entry = { ...work };
		out.add(entry);
		const gone = () => {
			out.delete(entry);
		};
		return new Unanswered(call.then(gone, gone), work);
	};
	const counted = <T>(
		call: Promise<unknown>,
		bounded: Promise<T>,
		work: Work,
	): Promise<T> =>
		bounded.catch((error) => {
			throw error instanceof DeadlineError ? giveUp(call, work) : error;
		});

	return {
		/** The calls out on any storage: they all hold threads of the one pool. */
		count: () => out.size,
		/** Where the longest-standing of them is, if any. */
		where: (): string | undefined => out.values().next().value?.place,
		/** The storage the calls from now on are made on. */
		on(storage: string, place: string) {
			current = { storage, place, keys: [] };
		},
		/** Whether a call that is still out on this storage was working on one of these. */
		holds: (keys: string[]) =>
			[...out].some(
				(entry) =>
					entry.storage === current.storage &&
					entry.keys.some((k) => keys.includes(k)),
			),
		workOn(keys: string[]) {
			current = { ...current, keys };
		},
		/** One more thing the calls from now on are working on. */
		also(key: string) {
			current = { ...current, keys: [...current.keys, key] };
		},
		/** A file call under the deadline. `work`: for a call made later, what it was made for. */
		io: <T>(call: Promise<T>, work: Work = current): Promise<T> =>
			counted(call, within(call, deadlineMs), work),
		/** The same for a call that hands back something to close (see `withinOrLate`). */
		ioLate: <T>(
			call: Promise<T>,
			late: (value: T, work: Work) => unknown,
		): Promise<T> => {
			const work = current;
			return counted(
				call,
				withinOrLate(call, deadlineMs, (value) => late(value, work)),
				work,
			);
		},
	};
}
