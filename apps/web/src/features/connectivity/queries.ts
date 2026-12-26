import type {
	ConnectivityStatus,
	ConnectivityTarget,
	HistoryRange,
	OutageRecord,
	TargetHistory,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useFeatures } from "@/lib/features";
import { meQueryKey } from "@/lib/session";
import { useSharedSubscription } from "@/lib/shared-subscription";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";

export const connectivityKey = ["connectivity", "status"] as const;
export const targetsKey = ["connectivity", "targets"] as const;
export const settingsKey = ["connectivity", "settings"] as const;

/** Whether the Activity feature is on (the monitor exists only with it). */
export function useActivityOn(): boolean {
	return useFeatures()?.includes("activity") === true;
}

/**
 * The monitor's status: `connectivity.status` once, then kept current by `connectivity.watch`, one subscription for every
 * window and page that shows it (the menu bar, the tab).
 */
export function useConnectivity(): {
	status: ConnectivityStatus | undefined;
	failed: boolean;
	enabled: boolean;
} {
	const queryClient = useQueryClient();
	const enabled = useActivityOn();
	const query = useQuery({
		queryKey: connectivityKey,
		queryFn: () => trpcClient.connectivity.status.query(),
		enabled,
	});
	useSharedSubscription<null>(
		enabled ? "connectivity.watch" : null,
		(_set, refused) => {
			const subscription = trpcClient.connectivity.watch.subscribe(undefined, {
				onData: (status: ConnectivityStatus) =>
					queryClient.setQueryData(connectivityKey, status),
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
		status: enabled ? query.data : undefined,
		failed: enabled && query.isError && query.data === undefined,
		enabled,
	};
}

export function useTargets() {
	return useQuery<ConnectivityTarget[]>({
		queryKey: targetsKey,
		queryFn: () => trpcClient.connectivity.targets.list.query(),
	});
}

export function useSettings() {
	return useQuery({
		queryKey: settingsKey,
		queryFn: () => trpcClient.connectivity.settings.get.query(),
	});
}

export function useHistory(id: string | undefined, range: HistoryRange) {
	return useQuery<TargetHistory>({
		queryKey: ["connectivity", "history", id, range],
		queryFn: () =>
			trpcClient.connectivity.history.query({ id: id as string, range }),
		enabled: id !== undefined,
		// the last hour is live; the longer ranges change by one point in five minutes or more
		refetchInterval: useInFrontInterval(range === "1h" ? 15_000 : 60_000, [
			"connectivity",
			"history",
			id,
			range,
		]),
	});
}

export function useOutages(limit = 50) {
	return useQuery<OutageRecord[]>({
		queryKey: ["connectivity", "outages", limit],
		queryFn: () => trpcClient.connectivity.outages.query({ limit }),
		refetchInterval: useInFrontInterval(30_000, [
			"connectivity",
			"outages",
			limit,
		]),
	});
}
