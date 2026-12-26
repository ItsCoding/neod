import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";
import { memoryKeys } from "../queries";

// What the written pages are read from. Nothing of it is kept across a reload: no query here is marked to be persisted.

export const pageKeys = {
	pages: ["memory", "pages"] as const,
	section: ["memory", "pages", "section"] as const,
	list: ["memory", "pages", "list"] as const,
	view: (note: string) => ["memory", "pages", "view", note] as const,
	history: (page: string) => ["memory", "pages", "history", page] as const,
};

/** A night's run writes while the page is open. */
const POLL_MS = 10_000;

export function useSection(on: boolean) {
	return useQuery({
		queryKey: pageKeys.section,
		queryFn: () => trpcClient.memory.pages.section.query(),
		enabled: on,
		retry: false,
		refetchInterval: (query) => (query.state.data ? false : 60_000),
	});
}

export function usePageList(on: boolean) {
	const interval = useInFrontInterval(POLL_MS, pageKeys.list);
	return useQuery({
		queryKey: pageKeys.list,
		queryFn: () => trpcClient.memory.pages.list.query({}),
		enabled: on,
		retry: false,
		refetchInterval: interval,
	});
}

export function usePageView(note: string | null) {
	const key = pageKeys.view(note ?? "");
	const interval = useInFrontInterval(POLL_MS, key);
	return useQuery({
		queryKey: key,
		queryFn: () => trpcClient.memory.pages.get.query({ note: note ?? "" }),
		enabled: note !== null,
		refetchInterval: interval,
	});
}

export function usePageHistory(page: string) {
	return useQuery({
		queryKey: pageKeys.history(page),
		queryFn: () => trpcClient.memory.pages.history.query({ page }),
	});
}

/** Everything Memory shows is read again. */
export function useMemoryChanged() {
	const client = useQueryClient();
	return useCallback(
		() => void client.invalidateQueries({ queryKey: memoryKeys.all }),
		[client],
	);
}
