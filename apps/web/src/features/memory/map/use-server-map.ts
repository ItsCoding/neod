import type { MemoryMapFilter } from "@neo/shared";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";

/** The server places new dots on a read, so the map is read again now and then while it is on screen. */
const POLL_MS = 30_000;

/**
 * The map as the server holds it, under the filter asked for. The one before stays while another is on its way, so that
 * the graph is not torn down on a change of filter. The input holds ids and flags only.
 */
export function useServerMap(filter: MemoryMapFilter) {
	const key = ["memory", "map", filter] as const;
	const interval = useInFrontInterval(POLL_MS, key);
	const query = useQuery({
		queryKey: key,
		queryFn: () => trpcClient.memory.map.query(filter),
		placeholderData: keepPreviousData,
		refetchInterval: interval,
	});
	return { map: query.data, error: query.error };
}
