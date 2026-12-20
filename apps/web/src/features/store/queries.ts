import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";

export const catalogKey = ["catalog"] as const;
export const catalogListKey = ["catalog", "list"] as const;

/** How often the list is asked again while a refresh runs (it checks out every source, which takes minutes). */
export const REFRESH_POLL_MS = 2000;
export const refreshPoll = (data: { refreshing: boolean } | undefined) =>
	data?.refreshing ? REFRESH_POLL_MS : false;

export function useCatalog() {
	return useQuery({
		queryKey: catalogListKey,
		queryFn: () => trpcClient.catalog.list.query(),
		staleTime: 60_000,
		refetchInterval: (query) => refreshPoll(query.state.data),
	});
}

export function useCatalogApp(key: string) {
	return useQuery({
		queryKey: ["catalog", "app", key],
		queryFn: () => trpcClient.catalog.get.query({ key }),
		staleTime: 60_000,
		retry: false,
	});
}

/** The project's README: fetched by the server (which asks GitHub once a day per app), so a slow answer does not hold the page. */
export function useCatalogReadme(key: string) {
	return useQuery({
		queryKey: ["catalog", "readme", key],
		queryFn: () => trpcClient.catalog.readme.query({ key }),
		staleTime: 5 * 60_000,
		retry: false,
	});
}

/** What the wizard may choose from: domains, places for folders. */
export function useCatalogContext() {
	return useQuery({
		queryKey: ["catalog", "context"],
		queryFn: () => trpcClient.catalog.context.query(),
	});
}

export function useStackNames() {
	return useQuery({
		queryKey: ["catalog", "stack-names"],
		queryFn: async () =>
			(await trpcClient.stacks.list.query()).map((s) => s.name as string),
		// read once per visit of the wizard: the server checks the name again
		staleTime: 0,
		gcTime: 0,
	});
}

export function useRefreshCatalog() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: () => trpcClient.catalog.refresh.mutate(),
		onSettled: () => client.invalidateQueries({ queryKey: catalogKey }),
	});
}
