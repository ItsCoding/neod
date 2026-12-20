// A compose file another app hands to the "New stack" page (the App Store): it is put into the editor, nothing is
// deployed. Kept in memory only, so that a compose file is never part of an address.

export type Prefill = {
	name: string;
	text: string;
	/** Why it has to be finished by hand, when that is so. */
	note: string | null;
};

let pending: Prefill | null = null;
const listeners = new Set<() => void>();

export function offerPrefill(prefill: Prefill): void {
	pending = prefill;
	for (const listener of listeners) listener();
}

/** Takes what waits, once. */
export function takePrefill(): Prefill | null {
	const taken = pending;
	pending = null;
	return taken;
}

/** Called when something is offered while the page is already open. */
export function onPrefill(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
