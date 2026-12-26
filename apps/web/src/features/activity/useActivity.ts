import type {
	ActivityEvent,
	ActivityKind,
	ActivityPoint,
	ActivityRange,
	ActivitySeries,
	ActivitySnapshot,
	BoxId,
	SystemFacts,
} from "@neo/shared";
import {
	type QueryClient,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { neoCode } from "@/lib/errors";
import { meQueryKey } from "@/lib/session";
import { useSharedSubscription } from "@/lib/shared-subscription";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";
import { useWindowVisible } from "@/lib/window";
import { boxInput, useBoxId } from "./box-context";
import { readBoxes } from "./useActivityBox";
import { useVisible } from "./useVisible";

export type Connection = "connecting" | "live" | "reconnecting";
type LiveState = { conn: Connection; latest: ActivitySnapshot | null };
const CONNECTING: LiveState = { conn: "connecting", latest: null };
const RETRY_MS = 5_000;

/** The server ended the session: re-check `auth.me`, and the auth gate sends the page to /login. */
function endIfUnauthenticated(queryClient: QueryClient, error: unknown) {
	if (neoCode(error) === "UNAUTHENTICATED") {
		void queryClient.invalidateQueries({ queryKey: meQueryKey });
		return true;
	}
	return false;
}

/**
 * The newest round of the Activity service (`activity.live`: a snapshot first, then one delta per round). One subscription
 * is shared by every page and widget that shows it; `enabled` false (the feature is off, no widget wants it) starts none, and a hidden tab holds none (the server then samples at its slow cadence).
 * So does an app that is not in front (a minimized window, a phone app behind another): it stays mounted, but asks for nothing.
 * `at` names the computer where the page's own (`BoxContext`) is not the one meant; each computer has its own subscription,
 * so that one computer's numbers can never stand for another's.
 */
export function useActivityLive(enabled = true, at?: BoxId): LiveState {
	const shown = useBoxId();
	const box = at ?? shown;
	const queryClient = useQueryClient();
	const visible = useVisible();
	const inFront = useWindowVisible();
	return useSharedSubscription<LiveState>(
		enabled && visible && inFront
			? box === "local"
				? "activity.live"
				: `activity.live:${box}`
			: null,
		(set, refused) => {
			let subscription: { unsubscribe: () => void } | undefined;
			let retry: ReturnType<typeof setTimeout> | undefined;
			let hadSnapshot = false;
			const subscribe = () => {
				const input = box === "local" ? undefined : { box };
				subscription = trpcClient.activity.live.subscribe(input, {
					onData(event) {
						hadSnapshot = true;
						const latest =
							event.kind === "snapshot" ? event.latest : event.snapshot;
						set({ conn: "live", latest });
						// a box without a round went quiet or old: the list of computers says which, at once
						if (box !== "local" && latest === null) readBoxes(queryClient);
					},
					onConnectionStateChange({ state }) {
						if (state !== "connecting" || !hadSnapshot) return;
						set((s) =>
							s.conn === "reconnecting" ? s : { ...s, conn: "reconnecting" },
						);
					},
					onError(error) {
						// the box was removed: nothing of it stays, and there is nothing to connect to again
						if (box !== "local" && neoCode(error) === "NOT_FOUND") {
							set(CONNECTING);
							readBoxes(queryClient);
							return;
						}
						set((s) => ({ ...s, conn: "reconnecting" }));
						if (endIfUnauthenticated(queryClient, error)) return;
						// The feature is off on this host: asking again would never help.
						if (neoCode(error) === "NOT_FOUND") return;
						// Refused by the access policy: asked again only once this network may do more.
						if (neoCode(error) === "FORBIDDEN") return refused();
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
}

const retryOther = (failures: number, error: unknown) =>
	neoCode(error) !== "UNAUTHENTICATED" &&
	neoCode(error) !== "NOT_FOUND" &&
	failures < 3;

/** Saved history of one series. The tier behind it moves a minute at a time, so a refresh every minute is all it needs. */
export function useActivityHistory(
	kind: ActivityKind,
	key: string,
	range: ActivityRange,
	enabled = true,
) {
	const box = useBoxId();
	const queryKey = ["activity", "history", kind, key, range, box];
	return useQuery({
		queryKey,
		queryFn: (): Promise<ActivityPoint[]> =>
			trpcClient.activity.history.query({
				kind,
				key,
				range,
				...boxInput(box),
			}),
		enabled,
		// a range switch keeps the old chart (dimmed) until the new one is there; another computer's is never kept
		placeholderData: (before, query) =>
			query?.queryKey.at(-1) === box ? before : undefined,
		refetchInterval: useInFrontInterval(60_000, queryKey),
		retry: retryOther,
	});
}

/** The sparklines of a table: every series of a kind. */
export function useActivitySeries(
	kind: "vm" | "container" | "stack" | "unit",
	range: "15m" | "1h" | "6h" = "1h",
	enabled = true,
) {
	const box = useBoxId();
	const queryKey = ["activity", "series", kind, range, box];
	return useQuery({
		queryKey,
		queryFn: (): Promise<ActivitySeries[]> =>
			trpcClient.activity.series.query({ kind, range, ...boxInput(box) }),
		enabled,
		refetchInterval: useInFrontInterval(60_000, queryKey),
		retry: retryOther,
	});
}

export function useSystemFacts(enabled = true) {
	const box = useBoxId();
	const queryKey = ["activity", "system", box];
	return useQuery({
		queryKey,
		queryFn: (): Promise<SystemFacts> =>
			box === "local"
				? trpcClient.activity.system.query()
				: trpcClient.activity.system.query({ box }),
		enabled,
		refetchInterval: useInFrontInterval(15_000, queryKey),
		retry: retryOther,
	});
}

export function useActivityEvents(
	input: {
		subjectKind?: ActivityKind;
		subjectKey?: string;
		limit?: number;
	} = {},
	enabled = true,
) {
	const box = useBoxId();
	const queryKey = ["activity", "events", input, box];
	return useQuery({
		queryKey,
		queryFn: (): Promise<ActivityEvent[]> =>
			trpcClient.activity.events.query({ ...input, ...boxInput(box) }),
		enabled,
		refetchInterval: useInFrontInterval(30_000, queryKey),
		retry: retryOther,
	});
}
