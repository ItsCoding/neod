import type { MemoryFactKind, MemoryFactState } from "@neo/shared";
import { useSyncExternalStore } from "react";
import type { HowSure } from "./facts-api";

// How the list of facts is filtered, kept while the app's pages change. Memory of the page only, like the search.

export type FactsView = {
	/** "none": facts of no project. */
	project: string;
	kind: MemoryFactKind | "";
	how: HowSure | "";
	/** "": every state; "faded": the current ones that faded. */
	state: MemoryFactState | "faded" | "";
	fresh: boolean;
};

export const NO_FACT_FILTERS: FactsView = {
	project: "",
	kind: "",
	how: "",
	state: "current",
	fresh: false,
};

let view = NO_FACT_FILTERS;
const listeners = new Set<() => void>();

export function setFactsView(patch: Partial<FactsView>): void {
	view = { ...view, ...patch };
	for (const listener of listeners) listener();
}

export const resetFactsView = () => setFactsView(NO_FACT_FILTERS);

export const useFactsView = () =>
	useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		() => view,
	);

// "New since your last look": two times in the browser's storage and nothing of any fact. A look ends when the list was not
// opened for half an hour.

const LOOK = "neo-memory-facts-look";
const LOOK_MS = 30 * 60_000;

function read(): { since: number; at: number } | null {
	try {
		const stored = JSON.parse(localStorage.getItem(LOOK) ?? "null");
		return typeof stored?.since === "number" && typeof stored?.at === "number"
			? stored
			: null;
	} catch {
		return null;
	}
}

function write(look: { since: number; at: number }) {
	try {
		localStorage.setItem(LOOK, JSON.stringify(look));
	} catch {
		// a full or closed storage only means that nothing counts as new
	}
}

/** Facts neod got after this time are new. */
export function lookSince(now: number): number {
	const look = read();
	if (!look) {
		write({ since: now, at: now });
		return now;
	}
	return now - look.at > LOOK_MS ? look.at : look.since;
}

/** The list was opened: the same, and the look goes on from now. */
export function visitFacts(now: number): number {
	const since = lookSince(now);
	write({ since, at: now });
	return since;
}
