import type { Attachments } from "./attachments.js";
import type { BackupWriter } from "./backup.js";
import type { NotesEvents } from "./events.js";

// The glue between N1's change events and N2's JSON backup: every change tells the writer which notes to look at. The
// writer compares the whole tree on each run, so it is enough to name the ids; for `deleted` the ids are gone from the tree,
// which is how the writer knows to remove their files (it deletes nothing for an id that was never scheduled).

/** How long a shutdown waits for the last export before it lets go (a hung share must not hold the server). */
const FLUSH_DEADLINE_MS = 10_000;

/**
 * Subscribes the writer to the notes' changes: `content`, `tree`, `trashed`, `restored` and `deleted` each schedule their ids.
 * Returns the function that unsubscribes.
 */
export function followNotes(
	events: Pick<NotesEvents, "subscribe">,
	backup: Pick<BackupWriter, "schedule">,
): () => void {
	return events.subscribe((change) => {
		for (const id of change.ids) backup.schedule(id);
	});
}

/**
 * Calls `rebind` when the chosen share turns mounted (it was not mounted, or another share was the last one seen). A share that
 * flaps between mounted and stalled makes one call per way back, never one per change: each call lets the root helper look at
 * the share, and a hung server must not collect a stuck helper thread on every flap. Returns the function that unsubscribes.
 */
export function rebindWhenMounted(
	nas: {
		onChange(
			listener: (mount: {
				spec: { name: string };
				status: { state: string };
			}) => void,
		): () => void;
	},
	chosen: () => string | null,
	rebind: () => void,
): () => void {
	// per share: an event of another share must not reset what is known about the chosen one
	const wasMounted = new Map<string, boolean>();
	return nas.onChange((mount) => {
		const name = mount.spec.name;
		const mounted = mount.status.state === "mounted";
		const before = wasMounted.get(name) === true;
		wasMounted.set(name, mounted);
		if (chosen() === name && mounted && !before) rebind();
	});
}

/** Exports what is pending, for at most `FLUSH_DEADLINE_MS`, then stops the writer. Never throws. */
export async function stopBackup(
	backup: Pick<BackupWriter, "flushAll" | "stop">,
	deadlineMs: number = FLUSH_DEADLINE_MS,
): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			backup.flushAll(),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, deadlineMs);
			}),
		]);
	} catch {
		// flushAll does not throw; whatever else happens, shutdown goes on
	} finally {
		if (timer) clearTimeout(timer);
		backup.stop();
	}
}

export interface Sweeper {
	/** One pass now; never throws (a failure goes to `onError`). */
	runNow(): Promise<void>;
	stop(): void;
}

/**
 * Removes attachments no note owns (see `Attachments.sweep`): once shortly after the start, when the storage and the bind
 * had a moment to come up, then every hour. A pass that finds the storage down just waits for the next one.
 */
export function startSweeper(
	attachments: Pick<Attachments, "sweep">,
	options: {
		firstMs?: number;
		everyMs?: number;
		onError?: (what: string, error: unknown) => void;
		/** Runs with every pass, also when the sweep of the attachments fails (other housekeeping that is due). */
		also?: () => void;
	} = {},
): Sweeper {
	let running: Promise<void> | null = null;
	const runNow = (): Promise<void> => {
		if (running) return running;
		try {
			options.also?.();
		} catch (error) {
			options.onError?.("the Notes housekeeping failed", error);
		}
		const run = attachments.sweep().then(
			() => undefined,
			(error) => options.onError?.("the Notes attachment sweep failed", error),
		);
		running = run;
		void run.then(() => {
			if (running === run) running = null;
		});
		return run;
	};
	const first = setTimeout(() => void runNow(), options.firstMs ?? 60_000);
	const every = setInterval(() => void runNow(), options.everyMs ?? 3_600_000);
	first.unref();
	every.unref();
	return {
		runNow,
		stop() {
			clearTimeout(first);
			clearInterval(every);
		},
	};
}
