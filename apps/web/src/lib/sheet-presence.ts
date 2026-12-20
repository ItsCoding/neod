import { useEffect, useSyncExternalStore } from "react";

/**
 * How many sheets (dialogs, action sheets) are open on a phone. The phone dock slides away while there is one, so a sheet's
 * Cancel is never under it. A counter, not a flag: a sheet can open another.
 */
let open = 0;
const listeners = new Set<() => void>();

function change(delta: number) {
	open += delta;
	for (const listener of listeners) listener();
}

/** Registers this sheet as open while `open` is true (and until it unmounts). */
export function useSheetPresence(isOpen: boolean): void {
	useEffect(() => {
		if (!isOpen) return;
		change(1);
		return () => change(-1);
	}, [isOpen]);
}

/** Some sheet is open. */
export function useAnySheetOpen(): boolean {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		() => open > 0,
		() => false,
	);
}
