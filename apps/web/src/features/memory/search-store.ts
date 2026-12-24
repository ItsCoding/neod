import type { MemoryKind, MemorySearchRequest } from "@neo/shared";
import { useSyncExternalStore } from "react";
import { sinceFor, type TimeFilter } from "./model";

// The search as it stands, kept while the app's pages change (a conversation and back). Memory of the page only: never the
// address bar, never the browser's storage.

export type Filters = {
	project: string;
	device: string;
	days: TimeFilter;
	/** "fact" and "chat": only those, once neod searches them. */
	kind: MemoryKind | "fact" | "chat" | "";
};

export type SearchState = {
	q: string;
	filters: Filters;
	/** The time the time filter counts back from: when it was chosen. */
	now: number;
	/** Conversations whose other matches are shown. */
	open: Readonly<Record<string, boolean>>;
};

export const NO_FILTERS: Filters = {
	project: "",
	device: "",
	days: "",
	kind: "",
};
const START: SearchState = { q: "", filters: NO_FILTERS, now: 0, open: {} };

let state = START;
const listeners = new Set<() => void>();

export function setSearch(patch: Partial<SearchState>): void {
	state = { ...state, ...patch };
	for (const listener of listeners) listener();
}

export const resetSearch = () => setSearch(START);

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};

export const useSearch = () => useSyncExternalStore(subscribe, () => state);

/** What is asked of neod, or null while nothing is typed. */
export function requestOf(
	{ filters, now }: SearchState,
	q: string,
): MemorySearchRequest | null {
	const text = q.trim().slice(0, 500);
	if (text === "") return null;
	const since = sinceFor(filters.days, now);
	return {
		q: text,
		...(filters.project ? { project: filters.project } : {}),
		...(filters.device ? { device: filters.device } : {}),
		// neod's request type learns "fact" and "chat" with the search index that holds them
		...(filters.kind ? { kind: filters.kind as MemoryKind } : {}),
		...(since === undefined ? {} : { since }),
	};
}
