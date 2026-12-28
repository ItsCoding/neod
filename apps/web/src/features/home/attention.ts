import type { AttentionItem } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { fromOutside } from "@/features/activity/box-context";
import { useFeatureIds } from "@/features/machines/detail/queries";
import { meQueryKey } from "@/lib/session";
import { useSharedSubscription } from "@/lib/shared-subscription";
import { trpcClient } from "@/lib/trpc";

export const attentionKey = ["attention", "list"] as const;

/**
 * What needs the owner (`attention.list`, kept current by `attention.watch`). Only asked when a feature that produces
 * items is on: machines, or the Assistant (a run that waits, failed or finished unseen).
 */
export function useAttention(options?: {
	/** Off where the page has nothing to show of it (the Machines app without a second box). */
	enabled?: boolean;
}): AttentionItem[] {
	return useAttentionState(options).items;
}

/**
 * Same as `useAttention`, and says whether the list has not been read yet (`pending`), so a page does not call the host healthy
 * before it knows. Nothing is pending when no feature produces items.
 */
export function useAttentionState(options?: { enabled?: boolean }): {
	items: AttentionItem[];
	pending: boolean;
	/** The list could not be read and no item is known (also when it could not be read again): the host is not called healthy. */
	failed: boolean;
} {
	const queryClient = useQueryClient();
	const features = useFeatureIds().data;
	const enabled =
		options?.enabled !== false &&
		(features?.includes("machines") === true ||
			features?.includes("assistant") === true);
	const query = useQuery({
		queryKey: attentionKey,
		queryFn: () => trpcClient.attention.list.query(),
		enabled,
	});
	// Only while a feature that produces items is on; one subscription for every page and window that shows attention.
	useSharedSubscription<null>(
		enabled ? "attention.watch" : null,
		(_set, refused) => {
			const subscription = trpcClient.attention.watch.subscribe(undefined, {
				onData: (items: AttentionItem[]) =>
					queryClient.setQueryData(attentionKey, items),
				onError: (error: unknown) => {
					const code = (error as { data?: { neoCode?: string } }).data?.neoCode;
					if (code === "FORBIDDEN") refused();
					if (code === "UNAUTHENTICATED")
						void queryClient.invalidateQueries({ queryKey: meQueryKey });
				},
			});
			return () => subscription.unsubscribe();
		},
		null,
	);
	return {
		items: enabled ? (query.data ?? []) : [],
		pending: enabled && query.isPending,
		failed: enabled && query.isError && !query.data?.length,
	};
}

/**
 * What a counter of the open items is called and what stands on it; null while there is nothing to count. A list that could not
 * be read is counted as not known, never left out.
 */
export function attentionCounter(
	open: number,
	failed: boolean,
): { label: string; count: number | "?" } | null {
	if (open > 0)
		return {
			label:
				open === 1 ? "1 item needs attention" : `${open} items need attention`,
			count: open,
		};
	return failed
		? { label: "Could not check what needs attention", count: "?" }
		: null;
}

/**
 * Where an item opens. The server names the page itself (`/docker/<name>/logs` for a crash loop and so on), and every
 * consumer (the tile, its sheet, the menu bar, the Dock's badges) goes through here. A server that still sends the old `/stacks/<name>`
 * (which is no page) gets the same mapping here: the page of a stack is `/docker/<name>`, and the words of each kind
 * say where to look.
 */
export function attentionHref(item: AttentionItem): string | null {
	const { href } = item;
	// one that points into Activity without a box means this server
	if (!href?.startsWith("/stacks/")) return href && fromOutside(href);
	const name = href.slice("/stacks/".length);
	if (item.id.startsWith("stack-crashloop:")) return `/docker/${name}/logs`;
	if (item.id.startsWith("stack-deploy-failed:"))
		return `/docker/${name}/deployments`;
	if (
		item.id.startsWith("stack-waiting-nas:") ||
		item.id.startsWith("stack-nas-stalled:")
	)
		return `/docker/${name}/storage`;
	return `/docker/${name}`;
}
