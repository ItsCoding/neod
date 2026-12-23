/**
 * Reads of /proc that can wait for as long as a NAS is gone: `cmdline` waits for the process's memory map lock, which a
 * process holds while it maps a file of a hung share, and `io` for its exec lock. Such a read keeps one thread of the
 * pool and cannot be taken back. So of one kind at most `max` are made at a time, a place is free only when its read
 * has come back, no file is read a second time while it is out, and a caller waits no longer than its own time.
 *
 * No import from this project: a test runs this file in a process of its own.
 */

/** A read that came back in time has at least this long, also when the caller's time is up. */
const GRACE_MS = 100;

/** Reads that have not come back, over every instance: the end of the helper looks here. */
let out = 0;
export const readsOut = (): number => out;

interface Read {
	done: Promise<unknown>;
	/** Somebody's time ran out while it was out. */
	givenUp: boolean;
}

/** `promise`'s end, or after `ms`; false for the latter. */
function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(false), ms);
		const ended = () => {
			clearTimeout(timer);
			resolve(true);
		};
		promise.then(ended, ended);
	});
}

export class HeldUpReads {
	readonly #out = new Map<string, Read>();
	readonly #waiting = new Set<() => void>();
	readonly #max: number;

	constructor(max = 2) {
		this.#max = max;
	}

	/**
	 * `read` under `key`, waited for while `left()` says there is time. Null when it was not made or has not come back.
	 * `read` must not throw.
	 */
	async run<T>(
		key: string,
		read: () => Promise<T>,
		left: () => number,
	): Promise<{ value: T } | null> {
		for (;;) {
			const same = this.#out.get(key);
			if (same) {
				// a place this caller was woken for and does not take is the next one's
				if (this.#out.size < this.#max) this.#wakeOne();
				return same.givenUp ? null : this.#wait<T>(same, left());
			}
			if (this.#out.size < this.#max)
				return this.#wait<T>(this.#start(key, read), left());
			const ms = left();
			if (this.#stuck() || ms <= 0) return null;
			await this.#turn(ms);
		}
	}

	/** Every place is held by a read somebody gave up: none will come free soon. */
	#stuck(): boolean {
		return (
			this.#out.size >= this.#max &&
			[...this.#out.values()].every((r) => r.givenUp)
		);
	}

	/** Until a place comes free for this caller, or all turn out stuck, or `ms` are over. */
	#turn(ms: number): Promise<void> {
		return new Promise((resolve) => {
			const wake = () => {
				clearTimeout(timer);
				this.#waiting.delete(wake);
				resolve();
			};
			const timer = setTimeout(wake, ms);
			this.#waiting.add(wake);
		});
	}

	/** One waiter for one free place, in the order they came: waking all of them costs the square of their number. */
	#wakeOne(): void {
		for (const wake of this.#waiting) {
			wake();
			return;
		}
	}

	#start(key: string, read: () => Promise<unknown>): Read {
		out += 1;
		const entry: Read = {
			done: read().finally(() => {
				out -= 1;
				this.#out.delete(key);
				this.#wakeOne();
			}),
			givenUp: false,
		};
		this.#out.set(key, entry);
		return entry;
	}

	async #wait<T>(entry: Read, ms: number): Promise<{ value: T } | null> {
		if (await within(entry.done, Math.max(GRACE_MS, ms)))
			return { value: (await entry.done) as T };
		entry.givenUp = true;
		if (this.#stuck()) for (const wake of this.#waiting) wake();
		return null;
	}
}

/** What `endProcess` uses of `process`. */
interface Ending {
	pid: number;
	exit: (code: number) => unknown;
	kill: (pid: number, signal: "SIGTERM") => unknown;
	removeAllListeners: (event: "SIGTERM") => unknown;
}

/**
 * Ends the helper. `process.exit` waits for every thread of the pool, so with a read still out it would never return,
 * and the socket would have nobody to answer it. Then the process is ended by a signal, which ends a waiting read too;
 * systemd counts SIGTERM as a clean end.
 */
export function endProcess(proc: Ending = process): void {
	if (readsOut() === 0) {
		proc.exit(0);
		return;
	}
	// with a handler the signal would only call it
	proc.removeAllListeners("SIGTERM");
	proc.kill(proc.pid, "SIGTERM");
}
