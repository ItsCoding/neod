/**
 * "Launch the Browser" while its one window is open (native UI B1.1): the window is focused as for any single-instance app,
 * and it is told to open a new tab. The window model knows nothing of tabs, so the request travels beside it, in memory.
 */

/** How long a request waits for a window that is still loading (the page of a window mounts a moment after its frame). */
const WAIT_MS = 5_000;

const listeners = new Set<() => void>();
/** When the requests that found no listener were made. */
let waiting: number[] = [];

/** Asks the open Browser window for a new tab. Kept for a few seconds while the window has not mounted yet. */
export function requestBrowserTab(): void {
	if (listeners.size === 0) {
		waiting.push(Date.now());
		return;
	}
	for (const listener of listeners) listener();
}

/** The Browser window listens while it is mounted; returns the function that stops it. */
export function onBrowserTabRequest(listener: () => void): () => void {
	listeners.add(listener);
	const now = Date.now();
	const due = waiting.filter((at) => now - at <= WAIT_MS);
	waiting = [];
	for (let i = 0; i < due.length; i++) listener();
	return () => {
		listeners.delete(listener);
	};
}

/** Forgets the requests nobody has taken (tests). */
export function clearBrowserTabRequests(): void {
	waiting = [];
}
