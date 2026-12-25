import type { ScheduleRow, ScheduleStore } from "./store.js";

// The one timer for what the server does at a given time. It sleeps until the next row, at most a minute (so that a clock
// that was set, or a machine that slept, is noticed), and not at all while there is none. A kind's handler gets its rows
// that are due and claims what it does. One that answers false can do nothing with them for now: they are not looked at
// again until somebody pokes, or another row's time comes.

const LONGEST = 60_000;

type Handler = (due: ScheduleRow[]) => Promise<unknown>;

export interface Scheduler {
	register(kind: string, handler: Handler): void;
	start(): void;
	stop(): void;
	/** Rows were added or moved. */
	poke(): void;
	/** Looks now; one look at a time. */
	run(): Promise<void>;
}

export function createScheduler(deps: {
	clock: () => number;
	store: ScheduleStore;
	onError?: (what: string, error: unknown) => void;
}): Scheduler {
	const { clock, store } = deps;
	const handlers = new Map<string, Handler>();
	let timer: NodeJS.Timeout | undefined;
	let started = false;
	let chain: Promise<void> = Promise.resolve();
	let running = false;

	/** `left`: what is still due was looked at just now, so it waits. */
	const arm = (left = false, since = 0, idle: readonly string[] = []) => {
		clearTimeout(timer);
		timer = undefined;
		if (!started || running) return;
		const next = store.nextAt(since, idle);
		if (next === null) return;
		const wait = Math.max(0, next - clock());
		timer = setTimeout(
			() => void run().catch((e) => deps.onError?.("schedule", e)),
			left && wait === 0 ? LONGEST : Math.min(wait, LONGEST),
		);
		timer.unref?.();
	};

	const look = async () => {
		if (!started) return;
		running = true;
		clearTimeout(timer);
		timer = undefined;
		const since = clock();
		const idle: string[] = [];
		try {
			for (const [kind, handler] of handlers) {
				try {
					const due = store.due(kind, clock());
					if (due.length > 0 && (await handler(due)) === false) idle.push(kind);
				} catch (error) {
					deps.onError?.(`schedule ${kind}`, error);
				}
			}
		} finally {
			running = false;
			arm(true, since, idle);
		}
	};

	const run = () => {
		const done = chain.then(look);
		chain = done.catch(() => undefined);
		return done;
	};

	return {
		register(kind, handler) {
			handlers.set(kind, handler);
		},
		start() {
			started = true;
			arm();
		},
		stop() {
			started = false;
			clearTimeout(timer);
			timer = undefined;
		},
		poke: () => arm(),
		run,
	};
}
