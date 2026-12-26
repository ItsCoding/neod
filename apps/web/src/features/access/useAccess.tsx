import { APP_IDS, type Level, type Network } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	createContext,
	type ReactNode,
	useContext,
	useEffect,
	useMemo,
	useRef,
} from "react";
import { useToast } from "@/components/ui/toast";
import { Splash } from "@/features/auth/AuthScreen";
import {
	onAccessRefusal,
	shownInline,
	watchApiRefusals,
} from "@/lib/access-refusals";
import { allowedMore, watchReturn } from "@/lib/allowed-more";
import { useSharedSubscription } from "@/lib/shared-subscription";
import { trpcClient } from "@/lib/trpc";
import { accessMineKey, accessPolicyKey } from "./keys";
import type { Levels } from "./model";
import { refreshFor } from "./refresh";

const RANK: Record<Level, number> = { hidden: 0, view: 1, full: 2 };

/** How long a refusal waits for the call site's own display before it toasts. */
const SHOWN_INLINE_WAIT_MS = 150;

export type AccessValue = {
	/** The network of this session, and what each app allows from it; undefined while the server has not said (all shown). */
	network: Network | undefined;
	ip: string | undefined;
	levels: Levels | undefined;
	/** False: a shell is refused over this connection (plain HTTP). Undefined while the server has not said. */
	shellTransport?: boolean | undefined;
};

const AccessContext = createContext<AccessValue | null>(null);

/** What the server says about this session's network; null outside a provider (a plain component test): nothing is restricted. */
export function useAccess(): AccessValue | null {
	return useContext(AccessContext);
}

/**
 * Reads `access.mine` (on start, on focus and every minute: the network can change when the laptop moves). Children render once
 * the first answer is in, so the Dock does not show an app and then take it away. A server that cannot answer leaves everything
 * shown: the server refuses what it must, the web only reflects. A change the policy refuses shows its sentence as a toast.
 */
export function AccessProvider({ children }: { children: ReactNode }) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const mine = useQuery({
		queryKey: accessMineKey,
		queryFn: () => trpcClient.access.mine.query(),
		refetchInterval: 60_000,
		// The network can change with the laptop: coming back to the tab asks again, whatever the shell tier says.
		refetchOnWindowFocus: "always",
	});

	const data = mine.data;
	const value = useMemo<AccessValue>(
		() => ({
			network: data?.network,
			ip: data?.ip,
			levels: data?.levels as Levels | undefined,
			shellTransport: data?.shellTransport,
		}),
		[data],
	);

	// A terminal, a console or a note that was refused asks again once the page is looked at again.
	useEffect(() => watchReturn(), []);

	// The stored policy changed: ask what this network may do now, and read the policy where a page shows it. A hidden tab
	// closes the feed and reads again when shown.
	useSharedSubscription<string | undefined>(
		"access.watch",
		(set) => {
			// (absent where a test stands in for the client with a part of it)
			const subscription = trpcClient.access?.watch?.subscribe(undefined, {
				onData: ({ revision }) =>
					set((seen) => {
						if (seen !== undefined && seen !== revision) {
							void queryClient.invalidateQueries({ queryKey: accessMineKey });
							void queryClient.invalidateQueries({ queryKey: accessPolicyKey });
						}
						return revision;
					}),
			});
			return () => subscription?.unsubscribe();
		},
		undefined,
	);

	// What this network may do changed: the apps concerned are read again, and what was refused may ask again.
	const levels = data?.levels as Levels | undefined;
	const before = useRef<Levels | undefined>(undefined);
	useEffect(() => {
		const earlier = before.current;
		if (!levels) return;
		before.current = levels;
		if (!earlier) return;
		const changed = APP_IDS.filter((app) => earlier[app] !== levels[app]);
		refreshFor(queryClient, changed);
		if (changed.some((app) => RANK[levels[app]] > RANK[earlier[app]]))
			allowedMore();
	}, [levels, queryClient]);

	// A refused change that nobody handles: say why, and look again at what this network allows.
	useEffect(() => {
		const timers = new Set<ReturnType<typeof setTimeout>>();
		const stop = onAccessRefusal((refusal) => {
			void queryClient.invalidateQueries({ queryKey: accessMineKey });
			// A call site that shows the sentence itself (a banner under its form) has had a moment to: not twice.
			const timer = setTimeout(() => {
				timers.delete(timer);
				if (!shownInline(refusal.message))
					toast(refusal.message, { kind: "warn" });
			}, SHOWN_INLINE_WAIT_MS);
			timers.add(timer);
		});
		// Plain HTTP routes (file uploads, the Assistant's messages) refuse the same way; the link does not see them.
		const unwatch = watchApiRefusals();
		return () => {
			stop();
			unwatch();
			for (const timer of timers) clearTimeout(timer);
		};
	}, [queryClient, toast]);

	// Waits for the first answer, not for the retries after a failure: then everything is shown until the server answers.
	if (mine.isPending && mine.failureCount === 0) return <Splash />;
	return (
		<AccessContext.Provider value={value}>{children}</AccessContext.Provider>
	);
}
