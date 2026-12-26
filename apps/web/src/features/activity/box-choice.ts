import type { BoxId } from "@neo/shared";
import { useEffect, useSyncExternalStore } from "react";

// Which computer the Activity app shows: one choice for all its tabs and its sidebar, kept while Activity is on the screen.
// Coming to Activity anew starts with this server, so that a link from elsewhere (a tile about this server) is not answered
// with another computer's numbers.

let choice: BoxId = "local";
let holders = 0;
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};
const chosen = () => choice;

export function chooseBox(box: BoxId): void {
	if (box === choice) return;
	choice = box;
	for (const listener of [...listeners]) listener();
}

export const useChosenBox = (): BoxId =>
	useSyncExternalStore(subscribe, chosen);

/** Held by every Activity page: the choice is forgotten when the last one is gone (not when one page replaces another). */
export function useHoldBoxChoice(): void {
	useEffect(() => {
		holders += 1;
		return () => {
			holders -= 1;
			queueMicrotask(() => {
				if (holders === 0) chooseBox("local");
			});
		};
	}, []);
}

/** For tests. */
export const resetBoxChoice = (): void => {
	choice = "local";
	holders = 0;
};
