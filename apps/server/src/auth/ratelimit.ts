// ponytail: in-memory and per process. Fine for one owner on one host; move to the
// database if neo ever runs as more than one process.
export class RateLimiter {
	private failures = new Map<string, number[]>();

	constructor(
		readonly max = 5,
		private readonly windowMs = 15 * 60 * 1000,
	) {}

	blocked(key: string, now: number): boolean {
		const recent = (this.failures.get(key) ?? []).filter(
			(t) => now - t < this.windowMs,
		);
		if (recent.length === 0) this.failures.delete(key);
		else this.failures.set(key, recent);
		return recent.length >= this.max;
	}

	get size(): number {
		return this.failures.size;
	}

	fail(key: string, now: number): void {
		// Every key whose newest entry has left the window is dead, so many distinct IPs cannot grow the map without bound.
		for (const [k, times] of this.failures) {
			if (now - (times[times.length - 1] ?? 0) >= this.windowMs) {
				this.failures.delete(k);
			}
		}
		this.failures.set(key, [...(this.failures.get(key) ?? []), now]);
	}

	reset(key: string): void {
		this.failures.delete(key);
	}

	/** Forgets every key. */
	clear(): void {
		this.failures.clear();
	}

	/**
	 * Counts an attempt before it is checked, in one synchronous step (so requests that run at once cannot all pass a check and
	 * count afterwards): returns the number of attempts in the window including this one (1..max), or 0 when the key is already at
	 * its limit and nothing was counted.
	 */
	take(key: string, now: number): number {
		if (this.blocked(key, now)) return 0;
		this.fail(key, now);
		return this.failures.get(key)?.length ?? 0;
	}

	/** Takes back one attempt that `take` counted (the right password is not a failure). Nothing else of the key changes. */
	refund(key: string): void {
		const times = this.failures.get(key);
		if (!times) return;
		times.pop();
		if (times.length === 0) this.failures.delete(key);
	}
}
