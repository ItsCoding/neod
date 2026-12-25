import type { MemoryMap, MemoryMapFilter } from "@neo/shared";

// Where the map's data comes from: one hook. neod does not serve the map yet, so there is no source, and the app shows no
// way to the map: no entry in the sidebar, no graph beside a search.

export interface MapAnswer {
	/** The map under the filter asked for; the one before it while that is on its way; undefined before the first. */
	map: MemoryMap | undefined;
	/** Why it could not be read, or null. */
	error: unknown;
}

/** Called like any hook: at the top of a component, with the filter as it stands. */
export type UseMemoryMap = (filter: MemoryMapFilter) => MapAnswer;

/** Set this to the hook that reads `memory.map`, and the map appears. */
export const mapSource = null as UseMemoryMap | null;
