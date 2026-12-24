import type { MemoryDelete, MemoryDeleteSize } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";

/** How big a deletion is, with the facts it takes where neod says them. */
export type DeleteSize = MemoryDeleteSize & { facts?: number };

export const deleteSizeKey = (what: MemoryDelete | null) =>
	["memory", "delete-size", what] as const;

export function useDeleteSize(what: MemoryDelete | null) {
	return useQuery({
		queryKey: deleteSizeKey(what),
		queryFn: (): Promise<DeleteSize> =>
			trpcClient.memory.storage.deleteSize.query(what as MemoryDelete),
		enabled: what !== null,
	});
}
