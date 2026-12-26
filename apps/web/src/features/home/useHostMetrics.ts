import {
	type QueryClient,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { neoCode } from "@/lib/errors";
import { meQueryKey } from "@/lib/session";
import { useSharedSubscription } from "@/lib/shared-subscription";
import { type RouterOutputs, trpcClient } from "@/lib/trpc";
import { chartSamples, type Range, STEP_MS } from "./series";

type Sample = RouterOutputs["metrics"]["history"][number];
/** `refused`: the access policy keeps the figures from this network, so nothing is asked again. */
export type Connection = "connecting" | "live" | "reconnecting" | "refused";

const HISTORY_KEY = ["metrics", "history"] as const;
/** Live samples kept per page view; the history query covers everything older. */
const LIVE_CAP = 1000;
const HISTORY_REFRESH_MS = 60_000;
const RETRY_MS = 5_000;
const HISTORY_RETRIES = 3;

type LiveState = {
	conn: Connection;
	latest: Sample | null;
	live: Sample[];
	/** `refused` only: the sentence of the refused call. */
	refused?: string;
};
const CONNECTING: LiveState = { conn: "connecting", latest: null, live: [] };

/** The server ended the session: re-check `auth.me`, and the auth gate sends the page to /login. */
function endIfUnauthenticated(queryClient: QueryClient, error: unknown) {
	if (neoCode(error) === "UNAUTHENTICATED") {
		void queryClient.invalidateQueries({ queryKey: meQueryKey });
		return true;
	}
	return false;
}

/**
 * Host metrics for Home. `metrics.live` sends a snapshot first and a delta per sample; tRPC resubscribes on its own
 * after a socket drop, so the next snapshot replaces the state (and the history is refetched). `series` is what the
 * charts draw for `range`.
 */
export function useHostMetrics(range: Range, enabled = true) {
	const queryClient = useQueryClient();
	// One `metrics.live` subscription for every page and window that shows host metrics; the live samples are shared.
	const state = useSharedSubscription<LiveState>(
		enabled ? "metrics.live" : null,
		(set, refused) => {
			let subscription: { unsubscribe: () => void } | undefined;
			let retry: ReturnType<typeof setTimeout> | undefined;
			let hadSnapshot = false;
			let lost = false;
			const subscribe = () => {
				subscription = trpcClient.metrics.live.subscribe(undefined, {
					onData(event) {
						if (event.kind === "snapshot") {
							if (lost) {
								lost = false;
								void queryClient.invalidateQueries({ queryKey: HISTORY_KEY });
							}
							hadSnapshot = true;
							set({
								conn: "live",
								latest: event.latest,
								live: event.latest ? [event.latest] : [],
							});
							return;
						}
						set((s) => ({
							conn: "live",
							latest: event.sample,
							live: [...s.live, event.sample].slice(-LIVE_CAP),
						}));
					},
					onConnectionStateChange({ state: connState }) {
						if (connState !== "connecting" || !hadSnapshot) return;
						lost = true;
						set((s) =>
							s.conn === "reconnecting" ? s : { ...s, conn: "reconnecting" },
						);
					},
					onError(error) {
						// Not a socket drop (tRPC reconnects those itself): the server ended the subscription.
						lost = true;
						// Refused by the access policy: asked again only once this network may do more.
						if (neoCode(error) === "FORBIDDEN") {
							set({ ...CONNECTING, conn: "refused", refused: error.message });
							refused();
							return;
						}
						set((s) => ({ ...s, conn: "reconnecting" }));
						if (endIfUnauthenticated(queryClient, error)) return;
						retry = setTimeout(subscribe, RETRY_MS);
					},
				});
			};
			subscribe();
			return () => {
				clearTimeout(retry);
				subscription?.unsubscribe();
			};
		},
		CONNECTING,
	);

	const history = useQuery({
		queryKey: [...HISTORY_KEY, range],
		queryFn: () =>
			trpcClient.metrics.history.query({ range }).catch((error: unknown) => {
				endIfUnauthenticated(queryClient, error);
				throw error;
			}),
		enabled,
		refetchInterval: HISTORY_REFRESH_MS,
		// A signed-out call will not succeed on retry.
		retry: (failures, error) =>
			neoCode(error) !== "UNAUTHENTICATED" && failures < HISTORY_RETRIES,
	});

	return {
		conn: state.conn,
		refused: state.refused,
		latest: state.latest,
		series:
			state.conn === "refused"
				? []
				: chartSamples(history.data ?? [], state.live, STEP_MS[range]),
	};
}
