import type { DbCommand } from "./notes-db-apply.js";
import { orderBetween } from "./notes-db-map.js";
import type { DbEntry } from "./notes-db-types.js";

// The keys of the own order grow when entries are put into the same spot again and again. A change that made one too long
// gives the entries around it new short keys, and writes its own way back in those keys. Pure.

/** A key longer than this is replaced (a key may have at most 200 characters). */
export const LONG_SORT_KEY = 100;
/** What the keys given instead have at most. */
const SHORT = 40;

/** `n` keys in order, after `lo` and before `hi` (null: that end is open). */
function spread(lo: string | null, hi: string | null, n: number): string[] {
	const keys: string[] = new Array(n);
	if (hi === null) {
		let last = lo;
		for (let i = 0; i < n; i++) {
			last = orderBetween(last, null);
			keys[i] = last;
		}
	} else if (lo === null) {
		let next = hi;
		for (let i = n - 1; i >= 0; i--) {
			next = orderBetween(null, next);
			keys[i] = next;
		}
	} else {
		const halve = (a: string, b: string, from: number, to: number) => {
			if (from >= to) return;
			const at = (from + to - 1) >> 1;
			const key = orderBetween(a, b);
			keys[at] = key;
			halve(a, key, from, at);
			halve(key, b, at + 1, to);
		};
		halve(lo, hi, 0, n);
	}
	return keys;
}

interface Place {
	id: string;
	key: string;
}

/** A key named by a command that undoes, with the entry it is the key of. */
function placesIn(command: DbCommand): Place[] {
	if (command.op === "entry.move") {
		const { entry, sort, expect } = command;
		return expect === undefined
			? [{ id: entry, key: sort }]
			: [
					{ id: entry, key: sort },
					{ id: entry, key: expect },
				];
	}
	if (command.op === "entry.add")
		return [{ id: command.entry.id, key: command.entry.sort }];
	if (command.op === "entry.purge" && command.expect)
		return [{ id: command.entry, key: command.expect.sort }];
	return [];
}

const nameOf = (place: Place) => `${place.id} ${place.key}`;

/**
 * What a renumbering did, for whoever still holds keys from before it (the undo steps of a device): per stretch the keys
 * just outside it, which stayed, and every place in it in order with its old and its new key.
 */
export type DbRenumbered = {
	lo: string | null;
	hi: string | null;
	places: [entry: string, from: string, to: string][];
}[];

/**
 * Keys from before the renumbering in the keys after it. A place the renumbering knew has its new key; the others named by
 * `commands`, older places of entries, go between the same neighbours and keep their order among each other.
 */
function newKeys(
	renumbered: DbRenumbered,
	commands: readonly DbCommand[],
): (id: string, key: string) => string {
	const known = new Map<string, string>();
	const byKey = new Map<string, string>();
	for (const { places } of renumbered)
		for (const [id, from, to] of places) {
			known.set(nameOf({ id, key: from }), to);
			byKey.set(from, to);
		}
	const older = [
		...new Set(commands.flatMap(placesIn).map((place) => place.key)),
	].sort();
	for (const { lo, hi, places } of renumbered) {
		/** By the number of known places before them. */
		const gaps = new Map<number, string[]>();
		for (const key of older) {
			if (byKey.has(key)) continue;
			if ((lo !== null && key <= lo) || (hi !== null && key >= hi)) continue;
			const at = places.filter((p) => p[1] < key).length;
			gaps.set(at, [...(gaps.get(at) ?? []), key]);
		}
		for (const [at, keys] of gaps) {
			const before = places[at - 1]?.[2] ?? lo;
			const after = places[at]?.[2] ?? hi;
			for (const [i, key] of spread(before, after, keys.length).entries())
				byKey.set(keys[i] as string, key);
		}
	}
	return (id, key) => known.get(nameOf({ id, key })) ?? byKey.get(key) ?? key;
}

/**
 * Lists of commands that name keys from before a renumbering, in the keys after it. All lists a device keeps are given at
 * once, so that a place named in two of them gets one new key.
 */
export function renumberCommands(
	lists: readonly (readonly DbCommand[])[],
	renumbered: DbRenumbered,
): DbCommand[][] {
	const now = newKeys(renumbered, lists.flat());
	const one = (c: DbCommand): DbCommand => {
		if (c.op === "entry.move")
			return {
				...c,
				sort: now(c.entry, c.sort),
				...(c.expect === undefined ? {} : { expect: now(c.entry, c.expect) }),
			};
		if (c.op === "entry.add")
			return {
				...c,
				entry: { ...c.entry, sort: now(c.entry.id, c.entry.sort) },
			};
		if (c.op === "entry.purge" && c.expect)
			return {
				...c,
				expect: { ...c.expect, sort: now(c.entry, c.expect.sort) },
			};
		return c;
	};
	return lists.map((list) => list.map(one));
}

/**
 * New keys for the entries around every key that is too long, and `inverses` in those keys: an entry undone goes back to
 * between the same neighbours. `entries` must be all of the database, deleted ones too. `moved` holds only entries that
 * have another key now.
 */
export function shortenSorts(
	entries: Iterable<DbEntry>,
	inverses: readonly DbCommand[],
): { moved: DbEntry[]; inverses: DbCommand[]; renumbered: DbRenumbered } {
	const all = [...entries];
	const places = new Map<string, Place>();
	for (const e of all) {
		const place = { id: e.id, key: e.sort };
		places.set(nameOf(place), place);
	}
	// Where an entry was, or will be again, takes part, so that it has a key among the new ones.
	for (const place of inverses.flatMap(placesIn))
		places.set(nameOf(place), place);
	const order = [...places.values()].sort((a, b) =>
		a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : 1,
	);

	/** Stretches of `order` that get new keys, apart from each other. */
	const windows: { from: number; to: number; keys: string[] }[] = [];
	for (const [at, place] of order.entries()) {
		if (place.key.length <= LONG_SORT_KEY) continue;
		if (at <= (windows.at(-1)?.to ?? -1)) continue;
		let from = at;
		let to = at;
		for (;;) {
			// A stretch next to the one before is one with it: the key at the edge of each has to stay.
			let before = windows.at(-1);
			while (before && from <= before.to + 1) {
				from = Math.min(from, before.from);
				windows.pop();
				before = windows.at(-1);
			}
			const lo = order[from - 1]?.key ?? null;
			const hi = order[to + 1]?.key ?? null;
			if (lo === null || hi === null || lo < hi) {
				const keys = spread(lo, hi, to - from + 1);
				if (keys.every((k) => k.length <= SHORT)) {
					windows.push({ from, to, keys });
					break;
				}
			}
			const width = to - from + 1;
			from = Math.max(0, from - width);
			to = Math.min(order.length - 1, to + width);
		}
	}

	const renumbered: DbRenumbered = windows.map(({ from, to, keys }) => ({
		lo: order[from - 1]?.key ?? null,
		hi: order[to + 1]?.key ?? null,
		places: keys.map((key, i) => {
			const place = order[from + i] as Place;
			return [place.id, place.key, key];
		}),
	}));

	const now = newKeys(renumbered, []);
	return {
		moved: all.flatMap((e) => {
			const sort = now(e.id, e.sort);
			return sort === e.sort ? [] : [{ ...e, sort }];
		}),
		inverses: renumberCommands([inverses], renumbered)[0] as DbCommand[],
		renumbered,
	};
}
