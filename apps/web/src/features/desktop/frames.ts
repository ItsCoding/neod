/**
 * At most this many service frames are alive at once (desktop spec section 4): an app in a frame holds a whole page,
 * its scripts and sockets. A WebView that finds no free slot shows a note with "Try again" instead of a frame.
 */
export const MAX_SERVICE_FRAMES = 8;

const held = new Set<symbol>();

/** Takes a slot (or keeps the one it has). False when all are in use. */
export function claimFrame(key: symbol): boolean {
	if (held.has(key)) return true;
	if (held.size >= MAX_SERVICE_FRAMES) return false;
	held.add(key);
	return true;
}

export function releaseFrame(key: symbol): void {
	held.delete(key);
}

/** For tests. */
export function resetFrames(): void {
	held.clear();
}
