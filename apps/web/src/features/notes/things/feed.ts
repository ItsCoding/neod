// Names and status of neod's things for whatever shows them on the screen (cells now; mentions and cards later): each asks
// for its thing with `watch`, and one request serves them all, again every 12 seconds while `active` (the page is in front and
// online). What was read last stays; `at` says when.
import type { NotesThing, NotesThingRef } from "@neo/shared";

const REFRESH_MS = 12_000;
/** Things that appear together are asked for together. */
const GATHER_MS = 50;
/** More than this go into several requests; so do long ids, which would not fit in one address. */
const CHUNK = 100;
const CHUNK_CHARS = 6000;

/** The refs in requests the server takes. */
function chunks(refs: NotesThingRef[]): NotesThingRef[][] {
	const all: NotesThingRef[][] = [];
	let size = 0;
	for (const ref of refs) {
		const chars = encodeURIComponent(JSON.stringify(ref)).length;
		const last = all.at(-1);
		if (!last || last.length >= CHUNK || size + chars > CHUNK_CHARS) {
			all.push([ref]);
			size = chars;
		} else {
			last.push(ref);
			size += chars;
		}
	}
	return all;
}

export type ThingStatusApi = {
	status(input: { refs: NotesThingRef[] }): Promise<{ things: NotesThing[] }>;
};

export const thingKey = (ref: NotesThingRef) => `${ref.kind}:${ref.id}`;

export type ThingFeed = ReturnType<typeof createThingFeed>;

export function createThingFeed(api: ThingStatusApi, now: () => number) {
	const watched = new Map<string, { ref: NotesThingRef; n: number }>();
	const known = new Map<string, NotesThing>();
	const listeners = new Set<() => void>();
	let active = false;
	let at: number | null = null;
	let failed = false;
	let busy = false;
	/** Every watched thing is due, not only the new ones. */
	let all = false;
	let gather: ReturnType<typeof setTimeout> | undefined;
	let again: ReturnType<typeof setTimeout> | undefined;

	const tell = () => {
		for (const listener of listeners) listener();
	};
	const stop = () => {
		clearTimeout(gather);
		clearTimeout(again);
		gather = undefined;
		again = undefined;
	};
	const soon = () => {
		if (active && gather === undefined && !busy)
			gather = setTimeout(() => void read(), GATHER_MS);
	};

	async function read() {
		clearTimeout(gather);
		gather = undefined;
		if (!active || busy || watched.size === 0) return;
		const whole = all;
		const refs = [...watched]
			.filter(([key]) => whole || !known.has(key))
			.map(([, w]) => w.ref);
		if (refs.length === 0) return;
		all = false;
		busy = true;
		if (whole) {
			clearTimeout(again);
			again = undefined;
		}
		try {
			for (const some of chunks(refs)) {
				const { things } = await api.status({ refs: some });
				for (const thing of things) known.set(thingKey(thing), thing);
			}
			if (whole || at === null) at = now();
			failed = false;
		} catch {
			failed = true;
		}
		busy = false;
		tell();
		if (!active || watched.size === 0) return;
		again ??= setTimeout(() => {
			again = undefined;
			all = true;
			void read();
		}, REFRESH_MS);
		// What appeared while this was on its way (not after a failure: that waits for the next round).
		if (!failed && [...watched.keys()].some((key) => !known.has(key))) soon();
	}

	return {
		/** Returns what ends the watching. */
		watch(ref: NotesThingRef): () => void {
			const key = thingKey(ref);
			const entry = watched.get(key) ?? {
				ref: { kind: ref.kind, id: ref.id },
				n: 0,
			};
			entry.n++;
			watched.set(key, entry);
			if (!known.has(key)) soon();
			else if (active && again === undefined && !busy) {
				all = true;
				soon();
			}
			return () => {
				entry.n--;
				if (entry.n > 0) return;
				watched.delete(key);
				if (watched.size === 0) stop();
			};
		},
		setActive(next: boolean) {
			if (next === active) return;
			active = next;
			if (!next) {
				stop();
				return;
			}
			all = true;
			soon();
		},
		/** An answer that came another way (the picker's search). */
		put(thing: NotesThing) {
			known.set(thingKey(thing), thing);
			tell();
		},
		get: (ref: NotesThingRef) => known.get(thingKey(ref)),
		/** When everything watched was last read. */
		at: () => at,
		failed: () => failed,
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}
