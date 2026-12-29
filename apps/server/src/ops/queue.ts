import type { MachineOp } from "@neo/shared";

const SLOW_OP_MS = 10 * 60_000;

interface Running<Op extends string> {
	op: Op;
	since: number;
}

/**
 * One operation at a time per key (a machine name), first come first served. Two ops on different keys run in
 * parallel. A call with an `opId` that ran within `dedupeMs` gets the first call's result instead of running again:
 * the browser retries a mutation after its connection dropped, and the machine must not start twice.
 */
export class OpQueue<Op extends string = MachineOp> {
	private readonly clock: () => number;
	private readonly dedupeMs: number;
	private readonly onSlow?: (key: string, op: Op, since: number) => void;
	private readonly onChange?: (key: string) => void;
	private readonly tails = new Map<string, Promise<unknown>>();
	private readonly running = new Map<string, Running<Op>>();
	private readonly seen = new Map<
		string,
		{ at: number; result: Promise<unknown> }
	>();

	constructor(opts: {
		clock: () => number;
		dedupeMs?: number;
		/** An op that runs longer than 10 minutes is reported here, never killed. */
		onSlow?: (key: string, op: Op, since: number) => void;
		/** A key started or finished an operation. */
		onChange?: (key: string) => void;
	}) {
		this.clock = opts.clock;
		this.dedupeMs = opts.dedupeMs ?? 600_000;
		this.onSlow = opts.onSlow;
		this.onChange = opts.onChange;
	}

	busy(key: string): { op: Op; since: number } | null {
		const hit = this.running.get(key);
		return hit ? { op: hit.op, since: hit.since } : null;
	}

	/** A key with an operation running or waiting for its turn, if there is one (of those `of` says yes to). */
	active(of: (key: string) => boolean = () => true): string | null {
		for (const key of this.tails.keys()) if (of(key)) return key;
		return null;
	}

	/**
	 * Short work that takes its turn like an operation but is not shown as one: what comes after it waits for it. It does not wait itself:
	 * null when an operation runs or waits for its turn.
	 */
	aside<T>(key: string, fn: () => Promise<T>): Promise<T> | null {
		if (this.tails.has(key)) return null;
		const result = fn();
		this.follow(key, result);
		return result;
	}

	run<T>(key: string, opId: string, op: Op, fn: () => Promise<T>): Promise<T> {
		const now = this.clock();
		for (const [id, entry] of this.seen)
			if (now - entry.at > this.dedupeMs) this.seen.delete(id);
		const dedupeKey = `${key}\u0000${opId}`;
		const earlier = this.seen.get(dedupeKey);
		if (earlier) return earlier.result as Promise<T>;

		const previous = this.tails.get(key) ?? Promise.resolve();
		const result = previous.then(async () => {
			const since = this.clock();
			this.running.set(key, { op, since });
			this.onChange?.(key);
			const timer = setTimeout(() => this.onSlow?.(key, op, since), SLOW_OP_MS);
			timer.unref?.();
			try {
				return await fn();
			} finally {
				clearTimeout(timer);
				this.running.delete(key);
				this.onChange?.(key);
			}
		});
		this.follow(key, result);
		this.seen.set(dedupeKey, { at: now, result });
		// A failed op may be tried again with the same id (the caller decided to retry after seeing the error).
		result.catch(() => {
			if (this.seen.get(dedupeKey)?.result === result)
				this.seen.delete(dedupeKey);
		});
		return result;
	}

	/** The next op waits for this one whatever its outcome. */
	private follow(key: string, result: Promise<unknown>): void {
		const tail = result.then(
			() => undefined,
			() => undefined,
		);
		this.tails.set(key, tail);
		void tail.then(() => {
			if (this.tails.get(key) === tail) this.tails.delete(key);
		});
	}
}
