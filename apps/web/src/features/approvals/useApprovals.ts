import type { ApprovalsView } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { meQueryKey } from "@/lib/session";
import { useSharedSubscription } from "@/lib/shared-subscription";
import { trpcClient } from "@/lib/trpc";
import { currentPushSubscription } from "@/pwa-register";

export const approvalsKey = ["approvals", "waiting"] as const;
/** The list in Sign-in security. */
export const historyKey = ["approvals", "history"] as const;
/** After a failed read: the server may just have been restarting. */
const RETRY_MS = 30_000;
/** The tag of the push message about a waiting browser, in front of its request's id. */
export const PUSH_TAG = "signin.browser:";

/** The browsers that wait and the ones just answered, kept current while the page is open. */
export function useApprovals(): ApprovalsView | undefined {
	const queryClient = useQueryClient();
	const query = useQuery({
		queryKey: approvalsKey,
		queryFn: () => trpcClient.approvals.waiting.query(),
		retry: false,
		refetchInterval: (q) => (q.state.status === "error" ? RETRY_MS : false),
	});
	// The feed only after a good read: a session the calls refuse opens none.
	useSharedSubscription<null>(
		query.isSuccess ? "approvals.watch" : null,
		() => {
			const subscription = trpcClient.approvals.watch.subscribe(undefined, {
				onData: (view: ApprovalsView) => {
					queryClient.setQueryData(approvalsKey, view);
					// what became of a browser is a new line of the list, and maybe a new device
					void queryClient.invalidateQueries({ queryKey: historyKey });
					void queryClient.invalidateQueries({ queryKey: ["devices"] });
				},
				onError: (error: unknown) => {
					const code = (error as { data?: { neoCode?: string } }).data?.neoCode;
					if (code === "UNAUTHENTICATED")
						void queryClient.invalidateQueries({ queryKey: meQueryKey });
				},
			});
			return () => subscription.unsubscribe();
		},
		null,
	);
	return query.data;
}

/**
 * Once per page load: a push subscription this browser already had is tied to this browser's approval, so the message about a
 * waiting browser reaches it. Nothing is subscribed that was not.
 */
export function useClaimPush(): void {
	useEffect(() => {
		void (async () => {
			try {
				const keys = await currentPushSubscription();
				if (keys) await trpcClient.notifications.claim.mutate(keys);
			} catch {
				// no push here, or the server did not answer: the next opening tries again
			}
		})();
	}, []);
}

/** A push message about a browser that no longer waits is taken off the screen. */
export function useClosePushMessages(view: ApprovalsView | undefined): void {
	useEffect(() => {
		if (!view || typeof navigator === "undefined") return;
		const waiting = new Set(view.requests.map((r) => `${PUSH_TAG}${r.id}`));
		void (async () => {
			const registration = await navigator.serviceWorker
				?.getRegistration("/")
				.catch(() => undefined);
			for (const shown of (await registration?.getNotifications?.()) ?? [])
				if (shown.tag.startsWith(PUSH_TAG) && !waiting.has(shown.tag))
					shown.close();
		})();
	}, [view]);
}
