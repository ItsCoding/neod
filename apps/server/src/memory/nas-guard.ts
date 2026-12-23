import { DeadlineError, within } from "../storage/browse.js";
import { MemoryLater } from "./errors.js";

// An operation on a hard-mounted NFS share that stops answering never returns and holds one of Node's few file threads. So
// there is one operation on the NAS at a time, each with a time limit: after it the caller hears "later", and nothing else
// starts until the hanging one lets go. At most one thread is stuck, and a late write cannot land on newer data.

/** How long one operation on the NAS may take, before what its size adds. */
export const NAS_LIMIT_MS = 10_000;
/** The slowest link a file is still waited for on: one second of the limit per this many bytes. */
const NAS_BYTES_PER_S = 1024 * 1024;
/** How long a computer is asked to wait when the NAS does not answer. */
const RETRY_S = 60;

export interface NasGuard {
	readonly limitMs: number;
	/** The limit of an operation that reads or writes `bytes`. */
	limitFor(bytes?: number): number;
	/**
	 * Runs `task` when the one before is done. Throws `MemoryLater` after the limit for its `bytes`, or while an operation
	 * hangs.
	 */
	run<T>(task: () => Promise<T>, bytes?: number): Promise<T>;
}

export function createNasGuard(
	limitMs = NAS_LIMIT_MS,
	log?: (message: string, detail?: Record<string, unknown>) => void,
): NasGuard {
	/** Done when the operation in flight has settled; it never rejects. */
	let running: Promise<void> | null = null;
	let hanging = false;
	const late = (error: unknown) => {
		if (error instanceof DeadlineError) throw new MemoryLater(RETRY_S);
		throw error;
	};
	const limitFor = (bytes = 0) =>
		limitMs + Math.ceil((bytes * 1000) / NAS_BYTES_PER_S);
	return {
		limitMs,
		limitFor,
		async run(task, bytes) {
			while (running) {
				if (hanging) throw new MemoryLater(RETRY_S);
				await within(running, limitMs).catch(late);
			}
			const work = task();
			const settled: Promise<void> = work
				.then(
					() => {},
					() => {},
				)
				.then(() => {
					running = null;
					hanging = false;
				});
			running = settled;
			return within(work, limitFor(bytes)).catch((error) => {
				if (error instanceof DeadlineError) {
					hanging = true;
					log?.("memory: the NAS does not answer");
				}
				return late(error);
			});
		},
	};
}
