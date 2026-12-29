import type {
	DropDeviceView,
	DropItemRemoved,
	DropItemRemoveInput,
	DropItemView,
	DropListOutput,
	DropSettings,
} from "@neo/shared";
import {
	keepPreviousData,
	type QueryClient,
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useOptimisticMutation } from "@/lib/mutations";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";

export const ITEMS_KEY = ["drop", "items"] as const;
export const DEVICES_KEY = ["drop", "devices"] as const;
export const USAGE_KEY = ["drop", "usage"] as const;
export const SETTINGS_KEY = ["drop", "settings"] as const;
export const TOKENS_KEY = ["drop", "tokens"] as const;
/** This device's registration. Deliberately outside `["drop", ...]`: a live event must not run it again (it writes to the database). */
export const ME_KEY = ["drop-me"] as const;

/** What a change of the history refreshes: the list and the usage bar (not the registration, the settings or the tokens). */
export function refreshHistory(queryClient: QueryClient): void {
	void queryClient.invalidateQueries({ queryKey: ITEMS_KEY });
	void queryClient.invalidateQueries({ queryKey: USAGE_KEY });
}

export function refreshDevices(queryClient: QueryClient): void {
	void queryClient.invalidateQueries({ queryKey: DEVICES_KEY });
}

/** What a change of a link or a room refreshes. */
export function refreshLinks(queryClient: QueryClient): void {
	void queryClient.invalidateQueries({ queryKey: LINKS_KEY });
	void queryClient.invalidateQueries({ queryKey: ROOMS_KEY });
}

/** A cached history (an infinite query's pages) with `change` applied to the items of every page. */
function mapHistory(
	current: { pages: DropListOutput[]; pageParams: unknown[] },
	change: (items: DropItemView[]) => DropItemView[],
) {
	return {
		...current,
		pages: current.pages.map((page) => ({
			...page,
			items: change(page.items),
		})),
	};
}

/** This session's own device. Asking registers it, so "Send to" on another device lists it. */
export function useMyDevice() {
	return useQuery({
		queryKey: ME_KEY,
		queryFn: () => trpcClient.drop.me.mutate(),
		staleTime: Number.POSITIVE_INFINITY,
	});
}

export function useDevices() {
	return useQuery({
		queryKey: DEVICES_KEY,
		queryFn: () => trpcClient.drop.devices.list.query(),
	});
}

/**
 * The history, newest first; `query` searches the names and the text. More pages come with `fetchNextPage`. While another search is
 * read, the previous results stay (`isPlaceholderData`), so the list does not flash empty between keystrokes.
 */
export function useHistory(query: string) {
	const search = query.trim();
	return useInfiniteQuery({
		queryKey: [...ITEMS_KEY, search],
		placeholderData: keepPreviousData,
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam }) =>
			trpcClient.drop.items.list.query({
				limit: 50,
				...(search ? { query: search } : {}),
				...(pageParam ? { cursor: pageParam } : {}),
			}),
		getNextPageParam: (last) => last.nextCursor ?? undefined,
	});
}

export function useUsage() {
	return useQuery({
		queryKey: USAGE_KEY,
		queryFn: () => trpcClient.drop.usage.query(),
	});
}

export function useDropSettings() {
	return useQuery({
		queryKey: SETTINGS_KEY,
		queryFn: () => trpcClient.drop.settings.get.query(),
	});
}

export function useNasShares(enabled: boolean) {
	return useQuery({
		queryKey: ["drop", "nas-shares"],
		queryFn: () => trpcClient.storage.mounts.list.query(),
		enabled,
		retry: false,
	});
}

export function useUploadTokens() {
	return useQuery({
		queryKey: TOKENS_KEY,
		queryFn: () => trpcClient.apiTokens.list.query({ kind: "drop-upload" }),
	});
}

/** The actions on the history. Each refreshes everything of Drop when it ends. */
export function useItemActions() {
	const queryClient = useQueryClient();
	const refresh = () => refreshHistory(queryClient);
	const addText = useMutation({
		mutationFn: (text: string) =>
			trpcClient.drop.items.addText.mutate({ text }),
		onSettled: refresh,
	});
	// Keep and Delete show their result at once (rule 5); a failure puts the item back and toasts why.
	const keep = useOptimisticMutation<unknown, string>({
		mutationFn: (id) => trpcClient.drop.items.keep.mutate({ id }),
		updates: [
			{
				queryKey: ITEMS_KEY,
				updater: (current, id) =>
					mapHistory(current, (items) =>
						items.map((item) =>
							item.id === id ? { ...item, kept: true, expiresAt: null } : item,
						),
					),
			},
		],
		invalidate: [ITEMS_KEY, USAGE_KEY],
		errorTitle: "Could not keep it",
	});
	// An answer that is not `ok` removed nothing: the refresh that follows brings the row back.
	const remove = useOptimisticMutation<DropItemRemoved, DropItemRemoveInput>({
		mutationFn: (input) => trpcClient.drop.items.remove.mutate(input),
		updates: [
			{
				queryKey: ITEMS_KEY,
				updater: (current, { id }) =>
					mapHistory(current, (items) =>
						items.filter((item) => item.id !== id),
					),
			},
		],
		// (links and rooms count what came through them)
		invalidate: [ITEMS_KEY, USAGE_KEY, LINKS_KEY, ROOMS_KEY],
		errorTitle: "Could not delete it",
	});
	const sendTo = useMutation({
		mutationFn: (args: { deviceId: string; itemId: string }) =>
			trpcClient.drop.sendTo.mutate(args),
	});
	const rename = useMutation({
		mutationFn: (args: { id: string; name: string }) =>
			trpcClient.drop.devices.rename.mutate(args),
		onSettled: () => refreshDevices(queryClient),
	});
	return { addText, keep, remove, sendTo, rename };
}

export type { DropDeviceView, DropSettings };

export const LINKS_KEY = ["drop", "links"] as const;

/** Every public link, newest first. */
export function useLinks() {
	return useQuery({
		queryKey: LINKS_KEY,
		queryFn: () => trpcClient.drop.links.list.query(),
	});
}

export const PUBLISHING_KEY = ["drop", "publishing"] as const;

/** The public hostname of the links: the name, the domain one is made under, and why none can be made now. */
export function usePublishing() {
	return useQuery({
		queryKey: PUBLISHING_KEY,
		queryFn: () => trpcClient.drop.publishing.status.query(),
	});
}

export const ROOMS_KEY = ["drop", "rooms"] as const;

/** Every room, newest first. */
export function useRooms() {
	return useQuery({
		queryKey: ROOMS_KEY,
		queryFn: () => trpcClient.drop.rooms.list.query(),
		// who is here changes without the owner doing anything
		refetchInterval: useInFrontInterval(15_000, ROOMS_KEY),
	});
}
