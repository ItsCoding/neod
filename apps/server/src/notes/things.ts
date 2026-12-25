import {
	NOTES_THINGS_LIMITS,
	type NotesThing,
	type NotesThingFact,
	type NotesThingRef,
	type NotesThingState,
	type NotesThingsFound,
	type NotesThingsSearchInput,
	THING_KINDS,
	type ThingKind,
} from "@neo/shared";

// Names and status of neod's own things for Notes: one feed for database columns, and later for mentions and cards. It only
// reads what the parts of neod already know (`things-sources.ts`); what a request may see is decided by the caller.

/** A thing as a part of neod lists it. */
export interface PartThing {
	id: string;
	name: string;
	state: NotesThingState;
	word: string;
	href: string | null;
	facts?: NotesThingFact[];
}

/** Each part reads its whole list. A kind without a part is not there on this server. */
export type ThingParts = Partial<Record<ThingKind, () => Promise<PartThing[]>>>;

/** How long a list is used before it is read again. */
const TTL_MS = 5_000;
/** A part that takes longer is "unknown" for this answer; it goes on and is used when it is done. */
const TIMEOUT_MS = 2_500;

export interface Things {
	search(
		input: NotesThingsSearchInput,
		hidden: ReadonlySet<ThingKind>,
	): Promise<NotesThingsFound>;
	/** One answer for each ref, in their order. */
	status(
		refs: readonly NotesThingRef[],
		hidden: ReadonlySet<ThingKind>,
	): Promise<NotesThing[]>;
}

interface Read {
	at: number;
	done: boolean;
	list: Promise<PartThing[] | null>;
}

/** A list to answer from; `age` in seconds when it is not the answer of the read that runs, but the one before. */
interface Known {
	list: PartThing[];
	age?: number;
}

const aged = (age: number | undefined) => (age === undefined ? {} : { age });

export function createThings(options: {
	parts: ThingParts;
	clock: () => number;
	ttlMs?: number;
	timeoutMs?: number;
	onError?: (kind: ThingKind, error: unknown) => void;
}): Things {
	const {
		parts,
		clock,
		ttlMs = TTL_MS,
		timeoutMs = TIMEOUT_MS,
		onError,
	} = options;
	const reads = new Map<ThingKind, Read>();
	/** The last list a part gave, for while its next read is late. */
	const last = new Map<ThingKind, { at: number; list: PartThing[] }>();

	/** The list of a kind, or null when it cannot be had now. A part that is still reading is never asked twice. */
	async function listOf(kind: ThingKind): Promise<Known | null> {
		const part = parts[kind];
		if (!part) return null;
		let read = reads.get(kind);
		if (!read || (read.done && clock() - read.at >= ttlMs)) {
			const next: Read = {
				at: clock(),
				done: false,
				list: (async () => part())()
					.then((list) => {
						last.set(kind, { at: clock(), list });
						return list;
					})
					.catch((error: unknown) => {
						// A part that says it cannot read is believed: the old list is not shown any more.
						last.delete(kind);
						onError?.(kind, error);
						return null;
					})
					.finally(() => {
						next.done = true;
						next.at = clock();
					}),
			};
			reads.set(kind, next);
			read = next;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<"late">((resolve) => {
			timer = setTimeout(() => resolve("late"), timeoutMs);
		});
		try {
			const list = await Promise.race([read.list, late]);
			if (list !== "late") return list && { list };
			const before = last.get(kind);
			return before
				? { list: before.list, age: Math.round((clock() - before.at) / 1000) }
				: null;
		} finally {
			clearTimeout(timer);
		}
	}

	/** An answer that tells nothing of the thing itself. */
	const without = (
		ref: NotesThingRef,
		state: NotesThingState,
		word: string,
	): NotesThing => ({
		kind: ref.kind,
		id: ref.id,
		name: null,
		state,
		word,
		href: null,
	});

	return {
		async status(refs, hidden) {
			const wanted = [...new Set(refs.map((r) => r.kind))].filter(
				(kind) => !hidden.has(kind),
			);
			const lists = new Map(
				await Promise.all(
					wanted.map(async (kind) => {
						const known = await listOf(kind);
						return [
							kind,
							known && {
								age: known.age,
								things: new Map(known.list.map((t) => [t.id, t])),
							},
						] as const;
					}),
				),
			);
			return refs.map((ref): NotesThing => {
				if (hidden.has(ref.kind))
					return without(ref, "hidden", "Not visible from here");
				const list = lists.get(ref.kind);
				if (!list)
					return without(
						ref,
						"unknown",
						parts[ref.kind] ? "Unknown" : "Not available",
					);
				const found = list.things.get(ref.id);
				if (found) return { kind: ref.kind, ...found, ...aged(list.age) };
				// An old list cannot say that something is gone: it may be newer than the list.
				return list.age === undefined
					? without(ref, "gone", "No longer there")
					: without(ref, "unknown", "Unknown");
			});
		},

		async search({ query, kinds }, hidden) {
			const asked = THING_KINDS.filter(
				(kind) => !kinds?.length || kinds.includes(kind),
			);
			const open = asked.filter((kind) => !hidden.has(kind) && parts[kind]);
			const needle = query.trim().toLocaleLowerCase("en");
			const found = await Promise.all(
				open.map(async (kind) => {
					const known = await listOf(kind);
					return {
						kind,
						age: known?.age,
						list:
							known?.list.filter((t) =>
								t.name.toLocaleLowerCase("en").includes(needle),
							) ?? null,
					};
				}),
			);
			// Every kind gets its share of the room first, so that a long list leaves the others in.
			const lengths = found.map((f) => f.list?.length ?? 0);
			const take = lengths.map(() => 0);
			for (let left: number = NOTES_THINGS_LIMITS.found, more = true; more; ) {
				more = false;
				for (const [i, length] of lengths.entries()) {
					if (left === 0 || (take[i] as number) >= length) continue;
					take[i] = (take[i] as number) + 1;
					left--;
					more = true;
				}
			}
			return {
				things: found.flatMap(({ kind, list, age }, i) =>
					(list ?? [])
						.slice(0, take[i])
						.map((t) => ({ kind, ...t, ...aged(age) })),
				),
				hidden: asked.filter((kind) => hidden.has(kind)),
				unavailable: found.filter((f) => f.list === null).map((f) => f.kind),
			};
		},
	};
}
