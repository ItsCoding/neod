import type { BoxId } from "@neo/shared";
import { useEffect, useSyncExternalStore } from "react";

// Which computer an app shows: one choice for all its pages and its sidebar, kept while the app is on the screen. Coming to it
// anew starts with this server, so that a link from elsewhere (a tile about this server) is not answered with another
// computer's numbers. Each app has a choice of its own: the box that Activity shows says nothing about the Disk app.

export interface BoxChoice {
	choose(box: BoxId): void;
	useChosen(): BoxId;
	/** Held by every page of the app: the choice is forgotten when the last one is gone (not when one page replaces another). */
	useHold(): void;
	/** For tests. */
	reset(): void;
}

export function createBoxChoice(): BoxChoice {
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
	const choose = (box: BoxId): void => {
		if (box === choice) return;
		choice = box;
		for (const listener of [...listeners]) listener();
	};
	return {
		choose,
		useChosen: () => useSyncExternalStore(subscribe, chosen),
		useHold: () =>
			useEffect(() => {
				holders += 1;
				return () => {
					holders -= 1;
					queueMicrotask(() => {
						if (holders === 0) choose("local");
					});
				};
			}, []),
		reset: () => {
			choice = "local";
			holders = 0;
		},
	};
}

/** The choice of the Activity app. */
export const activityChoice = createBoxChoice();
export const chooseBox = activityChoice.choose;
export const useHoldBoxChoice = activityChoice.useHold;
export const resetBoxChoice = activityChoice.reset;
