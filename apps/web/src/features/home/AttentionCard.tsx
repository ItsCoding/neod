import type { AttentionItem } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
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
	/** The list could not be read and none is known: the page must not call the host healthy. */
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
		failed: enabled && query.isError && query.data === undefined,
	};
}

/**
 * Where an item opens. The server names the page itself (`/docker/<name>/logs` for a crash loop and so on), and every
 * consumer (this card, the pills, the menu bar) goes through here. A server that still sends the old `/stacks/<name>`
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

/** The pills of the status banner: how many errors and warnings, each linking to the first of its kind. */
export function AttentionPills({ items }: { items: AttentionItem[] }) {
	const errors = items.filter((i) => i.level === "error");
	const warns = items.filter((i) => i.level === "warn");
	const pill = (list: AttentionItem[], kind: "error" | "warn") => {
		if (list.length === 0) return null;
		const label =
			list.length === 1
				? kind === "error"
					? "1 needs attention"
					: "1 warning"
				: kind === "error"
					? `${list.length} need attention`
					: `${list.length} warnings`;
		const body = (
			<Badge kind={kind} icon="alert-triangle">
				{label}
			</Badge>
		);
		const first = list[0];
		const href = first ? attentionHref(first) : undefined;
		return href ? (
			<NavLink href={href} className="hm-pill-link">
				{body}
			</NavLink>
		) : (
			body
		);
	};
	return (
		<div className="hm-pills">
			{pill(errors, "error")}
			{pill(warns, "warn")}
		</div>
	);
}
