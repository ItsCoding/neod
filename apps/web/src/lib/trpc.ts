import type { AppRouter } from "@neo/server";
import { QueryClient } from "@tanstack/react-query";
import {
	createTRPCClient,
	createWSClient,
	httpBatchLink,
	httpLink,
	splitLink,
	type TRPCClient,
	type TRPCLink,
	wsLink,
} from "@trpc/client";
import type { inferRouterOutputs } from "@trpc/server";
import { observable } from "@trpc/server/observable";
import {
	createTRPCOptionsProxy,
	type TRPCOptionsProxy,
} from "@trpc/tanstack-react-query";
import { refusalLink } from "@/lib/access-refusals";
import { shouldRetry } from "@/lib/errors";
import { persistQueries } from "@/lib/persist";
import { getCsrfToken } from "@/lib/session";
import { signedOutLink } from "@/lib/signed-out";

export type RouterOutputs = inferRouterOutputs<AppRouter>;
export type FeatureId = RouterOutputs["features"]["list"][number];

const CSRF_HEADER = "x-neo-csrf";

const http = {
	url: "/trpc",
	headers: (): Record<string, string> => {
		const token = getCsrfToken();
		return token ? { [CSRF_HEADER]: token } : {};
	},
};

const wsClient = createWSClient({
	url: () =>
		`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/trpc`,
	// The session is read once from the upgrade request's cookie, so a socket opened before sign-in would stay signed out:
	// connect lazily and drop the socket as soon as the last subscription ends. Subscriptions need no CSRF token (the
	// server checks the Origin of the upgrade), so there are no connection params either.
	lazy: { enabled: true, closeMs: 0 },
	retryDelayMs: (attempt) => Math.min(1000 * 2 ** attempt, 30_000),
	keepAlive: { enabled: true, intervalMs: 15_000, pongTimeoutMs: 5_000 },
});

/** Counts the calls of `reconnectLive`: a subscription that ends under a newer epoch than it started in was closed on purpose. */
let liveEpoch = 0;
/** Subscriptions that `reconnectLive` closed and that open again once the old socket is gone. */
const reopening = new Set<() => void>();

/**
 * Keeps a subscription alive across `reconnectLive`: closing the socket ends every subscription with a plain completion, which
 * would leave the page's feeds dead. This link notices that kind of end (the epoch moved on) and opens the same subscription
 * again on the new socket, without the page hearing of it. A completion or an error of any other kind goes through unchanged.
 */
export const reconnectLink: TRPCLink<AppRouter> =
	() =>
	({ op, next }) =>
		observable((observer) => {
			if (op.type !== "subscription") return next(op).subscribe(observer);
			let inner: { unsubscribe: () => void } | undefined;
			let stopped = false;
			const open = () => {
				const epoch = liveEpoch;
				inner = next(op).subscribe({
					next: (value) => observer.next(value),
					error: (error) => observer.error(error),
					complete: () => {
						if (stopped) return;
						if (epoch === liveEpoch) observer.complete();
						else reopening.add(open);
					},
				});
			};
			open();
			return () => {
				stopped = true;
				reopening.delete(open);
				inner?.unsubscribe();
			};
		});

/**
 * After a sign-in in the lock overlay: the live socket read the session once, from the cookie of its upgrade request, so the one
 * the signed-out page holds is still signed out. Closes it and opens every subscription again on a new socket (which carries the
 * new cookie), at once instead of after the reconnect backoff of up to 30 s.
 */
export async function reconnectLive(): Promise<void> {
	liveEpoch += 1;
	try {
		await wsClient.close();
	} catch {
		// Nothing was open.
	}
	const open = [...reopening];
	reopening.clear();
	for (const reopenOne of open) reopenOne();
}

export const trpcClient: TRPCClient<AppRouter> = createTRPCClient<AppRouter>({
	links: [
		// Tells the shell when the network policy refuses a change (a toast).
		refusalLink,
		// Opens a subscription again when `reconnectLive` closed the socket under it.
		reconnectLink,
		// Tells the page when any call answers 401, so a session that ended shows the lock screen over the desktop.
		signedOutLink,
		splitLink({
			condition: (op) => op.type === "subscription",
			true: wsLink({ client: wsClient }),
			// `context: { skipBatch: true }` sends a slow call alone: a batch answers when its last call does.
			false: splitLink({
				condition: (op) => op.context.skipBatch === true,
				true: httpLink(http),
				false: httpBatchLink(http),
			}),
		}),
	],
});

/**
 * The three stale tiers (design rule 4). A query younger than its tier is not fetched again when a component mounts or the
 * tab regains focus: without it every stale query refetched at once on return from a background tab (minimized windows stay
 * mounted).
 * - `live`: data that changes while you watch; it comes from a subscription or a poll that only runs in front
 *   (`useInFrontInterval`), this is the floor between two reads.
 * - `list`: lists and details; the default.
 * - `static`: settings, the feature list, the app registry: five minutes.
 */
export const STALE = { live: 5_000, list: 30_000, static: 300_000 } as const;
export const DEFAULT_STALE_MS = STALE.list;

export const queryClient = new QueryClient({
	defaultOptions: {
		queries: { staleTime: STALE.list, retry: shouldRetry },
	},
});

let persistence: ReturnType<typeof persistQueries> | undefined;

/** The shell queries (features, app registry, preferences, what this network allows): `static`, kept across reloads. */
const SHELL_KEYS = [
	["features"],
	["desktop", "apps"],
	["desktop", "prefs"],
	["access", "mine"],
] as const;
for (const key of SHELL_KEYS) {
	queryClient.setQueryDefaults(key, {
		staleTime: STALE.static,
		// A mount does not fetch again, except the first mount after a reload for what the cache restored: that is read once.
		refetchOnMount: (query) => persistence?.isUnrevalidated(query) ?? false,
		meta: { persist: true },
	});
}
// The tests build their own clients; the real one persists in the browser only.
if (import.meta.env.MODE !== "test" && typeof sessionStorage !== "undefined")
	persistence = persistQueries(queryClient);

/** TanStack Query options proxy for query/mutation hooks in later tasks. */
export const trpc: TRPCOptionsProxy<AppRouter> = createTRPCOptionsProxy({
	client: trpcClient,
	queryClient,
});
