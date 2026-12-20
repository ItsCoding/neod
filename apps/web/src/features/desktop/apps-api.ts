import { useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";

/** The owner's custom apps (`desktop.apps.list`). */
export const customAppsKey = ["desktop", "apps"] as const;
/** Public names and direct ports of stacks (`desktop.sources.list` without the candidates). */
export const sourcesKey = ["desktop", "sources"] as const;
/** The same with the candidates (stack services without an internal address): only the Add app dialog asks. */
export const candidatesKey = ["desktop", "sources", "candidates"] as const;

export function useCustomApps(enabled: boolean) {
	return useQuery({
		queryKey: customAppsKey,
		queryFn: () => trpcClient.desktop.apps.list.query(),
		enabled,
		staleTime: 30_000,
	});
}

export function useSources(enabled: boolean) {
	return useQuery({
		queryKey: sourcesKey,
		queryFn: () => trpcClient.desktop.sources.list.query(),
		enabled,
		staleTime: 30_000,
	});
}
