/** Fixed-capacity FIFO: pushing past capacity drops the oldest item. */
export class RingBuffer<T> {
	readonly #items: T[] = [];
	readonly capacity: number;

	constructor(capacity: number) {
		if (!Number.isInteger(capacity) || capacity < 1) {
			throw new RangeError(
				`capacity must be a positive integer, got ${capacity}`,
			);
		}
		this.capacity = capacity;
	}

	get size(): number {
		return this.#items.length;
	}

	push(item: T): void {
		this.#items.push(item);
		if (this.#items.length > this.capacity) this.#items.shift();
	}

	/** Oldest first. */
	toArray(): T[] {
		return [...this.#items];
	}
}
