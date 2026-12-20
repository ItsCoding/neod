import type {
	SpeedtestHistory,
	SpeedtestRange,
	SpeedtestRun,
	SpeedtestSettings,
	SpeedtestState,
} from "@neo/shared";
import {
	keepPreviousData,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useToast } from "@/components/ui/toast";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval, useRefetchOnFront } from "@/lib/visible-interval";

export const stateKey = ["speedtest", "state"] as const;
export const latestKey = ["speedtest", "latest"] as const;
export const historyKey = ["speedtest", "history"] as const;
export const runKey = ["speedtest", "run"] as const;
export const settingsKey = ["speedtest", "settings"] as const;

/** While a run goes the page asks every second; otherwise the next-run line only needs a look every 30 s. */
const RUNNING_POLL_MS = 1000;
const IDLE_POLL_MS = 30_000;

/**
 * What the server says about the schedule and the run in progress. When the run in progress ends (`running` turns null), or
 * when a run started that was not seen going (`lastRunAt` changed: a run that failed within a second, one between two polls),
 * the latest run, the history and any run shown by id are read again.
 */
export function useSpeedtestState() {
	const queryClient = useQueryClient();
	const front = useRefetchOnFront(stateKey);
	const query = useQuery<SpeedtestState>({
		queryKey: stateKey,
		queryFn: () => trpcClient.speedtest.state.query(),
		refetchInterval: (q) =>
			front ? (q.state.data?.running ? RUNNING_POLL_MS : IDLE_POLL_MS) : false,
	});
	const wasRunning = useRef<string | null>(null);
	const lastSeen = useRef<number | null | undefined>(undefined);
	const runId = query.data ? (query.data.running?.runId ?? null) : undefined;
	const lastRunAt = query.data?.lastRunAt;
	useEffect(() => {
		if (runId === undefined || lastRunAt === undefined) return;
		const ended = runId === null && wasRunning.current !== null;
		const unseen =
			lastSeen.current !== undefined && lastSeen.current !== lastRunAt;
		if (ended || unseen) {
			void queryClient.invalidateQueries({ queryKey: latestKey });
			void queryClient.invalidateQueries({ queryKey: historyKey });
			void queryClient.invalidateQueries({ queryKey: runKey });
		}
		wasRunning.current = runId;
		lastSeen.current = lastRunAt;
	}, [runId, lastRunAt, queryClient]);
	return query;
}

/** The newest run with numbers (ok or partial), with its points; null before the first one. Nothing is asked while `enabled` is false. */
export function useLatestRun(enabled = true) {
	return useQuery<SpeedtestRun | null>({
		queryKey: latestKey,
		queryFn: () => trpcClient.speedtest.latest.query(),
		enabled,
	});
}

/** One run by id, for a row picked in the history; nothing is asked while `id` is null. */
export function useRun(id: string | null) {
	return useQuery<SpeedtestRun>({
		queryKey: [...runKey, id],
		queryFn: () => trpcClient.speedtest.get.query({ id: id as string }),
		enabled: id !== null,
	});
}

export function useHistory(range: SpeedtestRange) {
	return useQuery<SpeedtestHistory>({
		queryKey: [...historyKey, range],
		queryFn: () => trpcClient.speedtest.history.query({ range }),
		// a range switch keeps the old chart on screen (dimmed) until the new one is there
		placeholderData: keepPreviousData,
		refetchInterval: useInFrontInterval(60_000, [...historyKey, range]),
	});
}

export function useSettings(enabled = true) {
	return useQuery<SpeedtestSettings>({
		queryKey: settingsKey,
		queryFn: () => trpcClient.speedtest.settings.get.query(),
		enabled,
	});
}

/**
 * Starts a manual run. Within a minute of the last manual start the server answers UNAVAILABLE with its own line ("Wait a minute
 * before the next test"), which is shown as it is; any other failure gets a plain line.
 */
export function useRunNow() {
	const queryClient = useQueryClient();
	const toast = useToast();
	return useMutation({
		mutationFn: () => trpcClient.speedtest.run.mutate(),
		onSuccess: () => queryClient.invalidateQueries({ queryKey: stateKey }),
		onError: (error) =>
			toast.error(
				"Could not start the speed test",
				neoCode(error) === "UNAVAILABLE" ? error : undefined,
			),
	});
}

export function useSaveSettings() {
	const queryClient = useQueryClient();
	const toast = useToast();
	return useMutation({
		onError: (error) =>
			toast.error("Could not save the speed test schedule", error),
		mutationFn: (next: SpeedtestSettings) =>
			trpcClient.speedtest.settings.set.mutate(next),
		onSuccess: (saved) => {
			queryClient.setQueryData(settingsKey, saved);
			void queryClient.invalidateQueries({ queryKey: stateKey });
		},
	});
}
