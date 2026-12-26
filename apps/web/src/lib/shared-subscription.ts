import { useRef, useSyncExternalStore } from "react";
import { onceAllowedMore } from "./allowed-more";

type Update<S> = S | ((previous: S) => S);

type Entry<S> = {
	state: S;
	initial: S;
	listeners: Set<() => void>;
	refs: number;
	/** Stops the underlying subscription; a no-op while it is suspended. */
	stop: () => void;
	/** Opens the underlying subscription again (the page is visible again); it sends a fresh snapshot. */
	begin: () => void;
	/** Stops waiting for a higher level, when the feed said it was refused. */
	forget: () => void;
	/** The page is hidden: the underlying subscription is closed, the state is kept. */
	suspended: boolean;
	/** Set while the last consumer has left and the subscription is only waiting out the grace period. */
	closing: boolean;
	stopped: boolean;
};

const registry = new Map<string, Entry<unknown>>();

/** How long a hidden page keeps its subscriptions: a quick look at another tab must not reopen every feed. */
export const SUSPEND_AFTER_MS = 10_000;

/** The subscriptions are closed (the page was hidden for `SUSPEND_AFTER_MS`). */
let away = false;
let suspendTimer: ReturnType<typeof setTimeout> | undefined;

function suspendAll() {
	away = true;
	for (const entry of [...registry.values()]) {
		if (entry.suspended) continue;
		entry.suspended = true;
		const stop = entry.stop;
		entry.stop = () => {};
		try {
			stop();
		} catch {
			// a teardown that throws must not keep the others open
		}
	}
}

function resumeAll() {
	away = false;
	for (const entry of [...registry.values()]) {
		if (!entry.suspended) continue;
		entry.suspended = false;
		try {
			entry.begin();
		} catch {
			// one feed that cannot start must not leave the others closed
		}
	}
}

let watchingVisibility = false;
/**
 * A background tab holds no live subscription: every event would re-render pages nobody sees (and keep a throttled tab
 * busy). After `SUSPEND_AFTER_MS` hidden each subscription is closed and its state kept; showing the page opens it again,
 * and the fresh snapshot replaces the state. Consumers stay registered throughout, so nothing flickers back to `initial`.
 */
function watchVisibility() {
	if (watchingVisibility || typeof document === "undefined") return;
	watchingVisibility = true;
	document.addEventListener("visibilitychange", () => {
		clearTimeout(suspendTimer);
		if (document.visibilityState === "hidden") {
			suspendTimer = setTimeout(suspendAll, SUSPEND_AFTER_MS);
		} else if (away) {
			resumeAll();
		}
	});
}

/**
 * One subscription per `key`, however many components use it (the classic page and every desktop window that shows
 * machines, stacks, sessions, attention or host metrics). The first consumer starts it, the last one stops it; the
 * state it produces is shared, so a consumer that joins late sees the current state at once instead of waiting for
 * the next event.
 *
 * `start(set, refused)` opens the subscription and returns its teardown. It calls `refused` when the access policy refuses
 * the feed: it is opened again once this network may do more. It calls `set` with the next state (or an updater)
 * whenever the subscription produces something; side effects that must happen once per event (writing the query
 * cache) belong inside `start`, not in the consumers. `initial` must be a stable value (a module constant): it is the
 * state before the first event and again after the last consumer has left.
 *
 * A null `key` is "not wanted right now" (a feature that is off): nothing is started and the state stays `initial`.
 * After the page was hidden for a while every subscription is closed and reopened when it is visible again (see `watchVisibility`).
 *
 * `key` must say everything `start` depends on. A consumer that joins an existing key does not start another one,
 * so its own `start` closure is not used.
 *
 * Teardown waits one microtask: React's StrictMode remount, or a window whose page is swapped for another page that
 * uses the same subscription (list to detail), keeps it open instead of closing and reopening it (which would cost a
 * fresh snapshot).
 */
type Start<S> = (
	set: (update: Update<S>) => void,
	refused: () => void,
) => () => void;

export function useSharedSubscription<S>(
	key: string | null,
	start: Start<S>,
	initial: S,
): S {
	const startRef = useRef(start);
	startRef.current = start;
	const initialRef = useRef(initial);
	initialRef.current = initial;

	// `subscribe` and `getSnapshot` are recreated only with the key, so React does not resubscribe on every render.
	const storeRef = useRef<{
		key: string | null;
		subscribe: (notify: () => void) => () => void;
		getSnapshot: () => S;
	} | null>(null);
	if (storeRef.current?.key !== key) {
		storeRef.current = {
			key,
			subscribe: (notify) =>
				key === null
					? () => {}
					: acquire(key, notify, startRef.current, initialRef.current),
			getSnapshot: () =>
				key === null
					? initialRef.current
					: (((registry.get(key) as Entry<S> | undefined)?.state ??
							initialRef.current) as S),
		};
	}
	const store = storeRef.current;
	return useSyncExternalStore(
		store.subscribe,
		store.getSnapshot,
		() => initialRef.current,
	);
}

function acquire<S>(
	key: string,
	notify: () => void,
	start: Start<S>,
	initial: S,
): () => void {
	watchVisibility();
	let entry = registry.get(key) as Entry<S> | undefined;
	if (entry) {
		entry.closing = false;
	} else {
		const created: Entry<S> = {
			state: initial,
			initial,
			listeners: new Set(),
			refs: 0,
			stop: () => {},
			begin: () => {},
			forget: () => {},
			suspended: false,
			closing: false,
			stopped: false,
		};
		entry = created;
		const set = (update: Update<S>) => {
			const next =
				typeof update === "function"
					? (update as (previous: S) => S)(created.state)
					: update;
			if (Object.is(next, created.state)) return;
			created.state = next;
			for (const listener of [...created.listeners]) listener();
		};
		const again = () => {
			// a hidden page opens it when it is shown
			if (created.stopped || created.suspended) return;
			const stop = created.stop;
			created.stop = () => {};
			stop();
			created.begin();
		};
		const refused = () => {
			created.forget();
			created.forget = onceAllowedMore(again);
		};
		created.begin = () => {
			created.forget();
			created.stop = start(set, refused);
		};
		registry.set(key, created as Entry<unknown>);
		// Registered before `start` runs, so an event delivered synchronously inside it finds the entry.
		if (away) created.suspended = true;
		else created.begin();
	}
	const live = entry;
	live.refs += 1;
	live.listeners.add(notify);
	return () => {
		live.listeners.delete(notify);
		live.refs -= 1;
		if (live.refs > 0) return;
		live.closing = true;
		queueMicrotask(() => {
			if (!live.closing || live.refs > 0 || live.stopped) return;
			live.stopped = true;
			if (registry.get(key) === (live as Entry<unknown>)) registry.delete(key);
			live.forget();
			live.stop();
		});
	};
}

/** How many subscriptions are open (tests, and a guard that a page does not leak one per render). */
export function openSharedSubscriptions(): string[] {
	return [...registry.keys()];
}
