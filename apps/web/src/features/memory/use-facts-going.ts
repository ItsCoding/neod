import type { MemoryDelete } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";

export const deleteSizeKey = (what: MemoryDelete | null) =>
	["memory", "delete-size", what] as const;

/** How big a deletion is, the facts it takes included. Null: nothing is chosen. */
export function useDeleteSize(what: MemoryDelete | null) {
	return useQuery({
		queryKey: deleteSizeKey(what),
		queryFn: () =>
			trpcClient.memory.storage.deleteSize.query(what as MemoryDelete),
		enabled: what !== null,
	});
}
