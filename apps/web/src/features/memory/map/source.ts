import type { MemoryMap, MemoryMapFilter } from "@neo/shared";
import { useServerMap } from "./use-server-map";

// Where the map's data comes from: one hook. The app's ways to the map (the sidebar's entry, the graph beside a search)
// are there as long as it is.

export interface MapAnswer {
	/** The map under the filter asked for; the one before it while that is on its way; undefined before the first. */
	map: MemoryMap | undefined;
	/** Why it could not be read, or null. */
	error: unknown;
}

/** Called like any hook: at the top of a component, with the filter as it stands. */
export type UseMemoryMap = (filter: MemoryMapFilter) => MapAnswer;

/** The hook that reads `memory.map`; null would take the map out of the app. */
export const mapSource = useServerMap as UseMemoryMap | null;
