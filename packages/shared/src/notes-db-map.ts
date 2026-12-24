// The entries of a database as a map that is never changed in place, and the keys that give them their own order. Pure.

const BUCKETS = 256;

function bucketOf(id: string): number {
	let hash = 0;
	for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) | 0;
	return (hash >>> 0) % BUCKETS;
}

/**
 * A map by id whose `set` and `delete` give a new map and copy one bucket of 256, not all entries: a database has 10,000 of
 * them and a command touches one. The server may fill it with only the entries a command needs.
 */
export class EntryMap<T extends { id: string }> {
	private constructor(
		private readonly buckets: readonly (ReadonlyMap<string, T> | undefined)[],
		readonly size: number,
	) {}

	static from<T extends { id: string }>(items: Iterable<T>): EntryMap<T> {
		const buckets: (Map<string, T> | undefined)[] = new Array(BUCKETS);
		let size = 0;
		for (const item of items) {
			const index = bucketOf(item.id);
			let bucket = buckets[index];
			if (!bucket) {
				bucket = new Map();
				buckets[index] = bucket;
			}
			if (!bucket.has(item.id)) size++;
			bucket.set(item.id, item);
		}
		return new EntryMap(buckets, size);
	}

	get(id: string): T | undefined {
		return this.buckets[bucketOf(id)]?.get(id);
	}

	has(id: string): boolean {
		return this.get(id) !== undefined;
	}

	set(item: T): EntryMap<T> {
		const index = bucketOf(item.id);
		const buckets = this.buckets.slice();
		const bucket = new Map(buckets[index]);
		const size = this.size + (bucket.has(item.id) ? 0 : 1);
		bucket.set(item.id, item);
		buckets[index] = bucket;
		return new EntryMap(buckets, size);
	}

	delete(id: string): EntryMap<T> {
		if (!this.has(id)) return this;
		const index = bucketOf(id);
		const buckets = this.buckets.slice();
		const bucket = new Map(buckets[index]);
		bucket.delete(id);
		buckets[index] = bucket;
		return new EntryMap(buckets, this.size - 1);
	}

	/** In no order that means anything: sort before showing. */
	*values(): IterableIterator<T> {
		for (const bucket of this.buckets) if (bucket) yield* bucket.values();
	}
}

const DIGITS = "0123456789abcdefghijklmnopqrstuvwxyz";
/** Keys made at an end are numbers of this many digits, a step apart, so that 10,000 appends stay as short as one. */
const WIDTH = 8;
const STEP = 36 ** 3;
const MIDDLE = 36 ** WIDTH / 2;

/** A key never ends in "0": there is always room before it. */
const fromNumber = (n: number): string => {
	const key = n.toString(36).padStart(WIDTH, "0");
	return key.endsWith("0") ? `${key.slice(0, -1)}1` : key;
};

const headOf = (key: string): number =>
	Number.parseInt(key.slice(0, WIDTH).padEnd(WIDTH, "0"), 36);

/** A key strictly between `a` and `b`, which are in this order; `b` null is "no upper end". */
function middle(a: string, b: string | null): string {
	if (b !== null) {
		let same = 0;
		while ((a[same] ?? "0") === b[same]) same++;
		if (same > 0)
			return b.slice(0, same) + middle(a.slice(same), b.slice(same));
	}
	const low = a ? DIGITS.indexOf(a.charAt(0)) : 0;
	const high = b !== null ? DIGITS.indexOf(b.charAt(0)) : 36;
	if (high - low > 1) return DIGITS.charAt(Math.round((low + high) / 2));
	if (b !== null && b.length > 1) return b.slice(0, 1);
	return DIGITS.charAt(low) + middle(a.slice(1), null);
}

/**
 * A sort key after `before` and before `after` (null: that end is open). Keys compare by code unit. Two devices can make the
 * same key at once; entries of one key are ordered by their ids, and between two such keys there is no room: `after` is given.
 */
export function orderBetween(
	before: string | null,
	after: string | null,
): string {
	if (before === null && after === null) return fromNumber(MIDDLE + 1);
	if (after === null) {
		const next = headOf(before as string) + STEP;
		return next < 36 ** WIDTH
			? fromNumber(next)
			: middle(before as string, null);
	}
	if (before === null) {
		const next = headOf(after) - STEP;
		return next > 0 ? fromNumber(next) : middle("", after);
	}
	return before < after ? middle(before, after) : after;
}
