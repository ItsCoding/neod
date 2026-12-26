import type {
	FlowLive,
	FlowQueryInput,
	FlowQueryResult,
	FlowRow,
	FlowSeries,
	FlowTickerItem,
	NetflowsStatus,
	NewDestination,
} from "@neo/shared";
import {
	keepPreviousData,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useCallback, useMemo } from "react";
import { useVisible } from "@/features/activity/useVisible";
import { neoCode } from "@/lib/errors";
import { meQueryKey } from "@/lib/session";
import { useSharedSubscription } from "@/lib/shared-subscription";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval, useRefetchOnFront } from "@/lib/visible-interval";
import { type Filters, parseFilters, toSearch } from "./filters";

export const statusKey = ["netflows", "status"] as const;
export const queryKey = (input: FlowQueryInput) =>
	["netflows", "query", input] as const;
export const newKey = ["netflows", "new"] as const;
export const alertsKey = ["netflows", "alerts"] as const;

/** The state of the feature: on or off, the sources, the prerequisites, the location databases. */
export function useNetflowsStatus() {
	return useQuery<NetflowsStatus>({
		queryKey: statusKey,
		queryFn: () => trpcClient.netflows.status.query(),
		refetchInterval: useInFrontInterval(15_000, statusKey),
	});
}

/** The rows, the KPIs, the globe and the diagram for the filters. The last answer stays on screen while the next one loads. */
export function useFlowQuery(input: FlowQueryInput, enabled: boolean) {
	const front = useRefetchOnFront(queryKey(input));
	return useQuery<FlowQueryResult>({
		queryKey: queryKey(input),
		queryFn: () => trpcClient.netflows.query.query(input),
		placeholderData: keepPreviousData,
		enabled,
		// right after "Turn on" the first window takes seconds: an empty answer is asked again soon
		refetchInterval: (query) =>
			front
				? input.range === "live" || query.state.data?.total === 0
					? 5_000
					: 20_000
				: false,
	});
}

export type OwnerChoice = { owner: string; label: string; bytes: number };

/**
 * Every owner that has traffic in the range, whatever the other filters say, for the owner pickers (a picker built from the
 * filtered result would lose the owners the filter just left out). It has a small procedure of its own: the whole query
 * would build the globe and the diagram again just to read the owner column.
 */
export function useOwnerChoices(
	range: FlowQueryInput["range"],
	enabled: boolean,
) {
	const front = useRefetchOnFront(["netflows", "owners", range]);
	return useQuery<OwnerChoice[]>({
		queryKey: ["netflows", "owners", range],
		queryFn: () => trpcClient.netflows.owners.query({ range }),
		enabled,
		staleTime: 30_000,
		// right after "Turn on" there are no owners yet: ask again soon, then now and then for new ones
		refetchInterval: (query) =>
			front ? (query.state.data?.length ? 30_000 : 5_000) : false,
		placeholderData: keepPreviousData,
	});
}

export function useNewDestinations(enabled: boolean) {
	return useQuery<NewDestination[]>({
		queryKey: newKey,
		queryFn: () => trpcClient.netflows.newDestinations.query(),
		enabled,
		refetchInterval: useInFrontInterval(30_000, newKey),
	});
}

/** The owners whose "Tell me" switch is on. */
export function useAlerts(enabled: boolean) {
	return useQuery<string[]>({
		queryKey: alertsKey,
		queryFn: () => trpcClient.netflows.alerts.query(),
		enabled,
	});
}

/** After a change (on or off, a switch, a dismissal, deleted history): everything the tab shows is read again. */
export function useRefreshNetflows() {
	const client = useQueryClient();
	return useCallback(
		() => client.invalidateQueries({ queryKey: ["netflows"] }),
		[client],
	);
}

export type LiveState = {
	conn: "connecting" | "live" | "reconnecting";
	latest: FlowLive | null;
	/** Newest first; at most TICKER_MAX. */
	ticker: FlowTickerItem[];
};
export const LIVE_INITIAL: LiveState = {
	conn: "connecting",
	latest: null,
	ticker: [],
};
export const TICKER_MAX = 60;

/**
 * `netflows.live`: the connections of the last minute and what opened or closed since the last message, every two seconds. One
 * subscription however many windows show the tab; a hidden page holds none (the server samples nothing for it).
 */
export function useFlowLive(enabled: boolean): LiveState {
	const queryClient = useQueryClient();
	const visible = useVisible();
	return useSharedSubscription<LiveState>(
		enabled && visible ? "netflows.live" : null,
		(set, refused) => {
			const subscription = trpcClient.netflows.live.subscribe(undefined, {
				onData(live: FlowLive) {
					set((s) => ({
						conn: "live",
						latest: live,
						ticker: [...[...live.ticker].reverse(), ...s.ticker].slice(
							0,
							TICKER_MAX,
						),
					}));
				},
				onConnectionStateChange({ state }: { state: string }) {
					if (state === "connecting")
						set((s) => (s.latest ? { ...s, conn: "reconnecting" } : s));
				},
				onError(error: unknown) {
					if (neoCode(error) === "FORBIDDEN") refused();
					if (neoCode(error) === "UNAUTHENTICATED")
						void queryClient.invalidateQueries({ queryKey: meQueryKey });
				},
			});
			return () => subscription.unsubscribe();
		},
		LIVE_INITIAL,
	);
}

/** The filters in the URL search params, and a setter that merges a change into them. */
export function useFilters(): [Filters, (patch: Partial<Filters>) => void] {
	const search = useSearch({ strict: false }) as Record<string, unknown>;
	const navigate = useNavigate();
	const filters = useMemo(() => parseFilters(search), [search]);
	const set = useCallback(
		(patch: Partial<Filters>) => {
			const next = { ...filters, ...patch };
			void navigate({ search: toSearch(next), replace: true } as never);
		},
		[filters, navigate],
	);
	return [filters, set];
}

/** The history behind one row, read when the row is opened. */
export function useFlowSeries(
	row: Pick<
		FlowRow,
		"owner" | "direction" | "peerIp" | "port" | "proto" | "scope"
	>,
	range: FlowQueryInput["range"],
	enabled: boolean,
) {
	return useQuery<FlowSeries>({
		queryKey: ["netflows", "series", row, range],
		queryFn: () =>
			trpcClient.netflows.series.query({
				owner: row.owner,
				direction: row.direction,
				peerIp: row.peerIp,
				port: row.port,
				proto: row.proto,
				scope: row.scope,
				// five minutes would be one point: the live range shows the last hour
				range: range === "live" ? "1h" : range,
			}),
		enabled,
		staleTime: 20_000,
	});
}
