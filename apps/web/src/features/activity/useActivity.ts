import type {
	ActivityEvent,
	ActivityKind,
	ActivityPoint,
	ActivityRange,
	ActivitySeries,
	ActivitySnapshot,
	SystemFacts,
} from "@neo/shared";
import {
	keepPreviousData,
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
 */
export function useActivityLive(enabled = true): LiveState {
	const queryClient = useQueryClient();
	const visible = useVisible();
	const inFront = useWindowVisible();
	return useSharedSubscription<LiveState>(
		enabled && visible && inFront ? "activity.live" : null,
		(set) => {
			let subscription: { unsubscribe: () => void } | undefined;
			let retry: ReturnType<typeof setTimeout> | undefined;
			let hadSnapshot = false;
			const subscribe = () => {
				subscription = trpcClient.activity.live.subscribe(undefined, {
					onData(event) {
						hadSnapshot = true;
						set({
							conn: "live",
							latest: event.kind === "snapshot" ? event.latest : event.snapshot,
						});
					},
					onConnectionStateChange({ state }) {
						if (state !== "connecting" || !hadSnapshot) return;
						set((s) =>
							s.conn === "reconnecting" ? s : { ...s, conn: "reconnecting" },
						);
					},
					onError(error) {
						set((s) => ({ ...s, conn: "reconnecting" }));
						if (endIfUnauthenticated(queryClient, error)) return;
						// The feature is off on this host: asking again would never help.
						if (neoCode(error) === "NOT_FOUND") return;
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
	return useQuery({
		queryKey: ["activity", "history", kind, key, range],
		queryFn: (): Promise<ActivityPoint[]> =>
			trpcClient.activity.history.query({ kind, key, range }),
		enabled,
		// a range switch keeps the old chart (dimmed) until the new one is there
		placeholderData: keepPreviousData,
		refetchInterval: useInFrontInterval(60_000, [
			"activity",
			"history",
			kind,
			key,
			range,
		]),
		retry: retryOther,
	});
}

/** The sparklines of a table: every series of a kind. */
export function useActivitySeries(
	kind: "vm" | "container" | "stack" | "unit",
	range: "15m" | "1h" | "6h" = "1h",
	enabled = true,
) {
	return useQuery({
		queryKey: ["activity", "series", kind, range],
		queryFn: (): Promise<ActivitySeries[]> =>
			trpcClient.activity.series.query({ kind, range }),
		enabled,
		refetchInterval: useInFrontInterval(60_000, [
			"activity",
			"series",
			kind,
			range,
		]),
		retry: retryOther,
	});
}

export function useSystemFacts(enabled = true) {
	return useQuery({
		queryKey: ["activity", "system"],
		queryFn: (): Promise<SystemFacts> => trpcClient.activity.system.query(),
		enabled,
		refetchInterval: useInFrontInterval(15_000, ["activity", "system"]),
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
	return useQuery({
		queryKey: ["activity", "events", input],
		queryFn: (): Promise<ActivityEvent[]> =>
			trpcClient.activity.events.query(input),
		enabled,
		refetchInterval: useInFrontInterval(30_000, ["activity", "events", input]),
		retry: retryOther,
	});
}
