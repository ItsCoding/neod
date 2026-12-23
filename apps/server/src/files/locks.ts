/** Calls waiting for the previous call on the same path. */
export class PathLocks {
	readonly #tails = new Map<string, Promise<unknown>>();
	async run<T>(key: string, task: () => Promise<T>): Promise<T> {
		const previous = this.#tails.get(key) ?? Promise.resolve();
		const next = previous.then(task, task);
		const tail = next.catch(() => {});
		this.#tails.set(key, tail);
		try {
			return await next;
		} finally {
			if (this.#tails.get(key) === tail) this.#tails.delete(key);
		}
	}
}
