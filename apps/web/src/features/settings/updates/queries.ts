import type {
	AptRun,
	AptRunDetail,
	AptStatusView,
	RebootImpact,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";

export const aptStatusKey = ["updates", "apt", "status"] as const;
export const aptRunsKey = ["updates", "apt", "runs"] as const;
export const aptRunKey = (id: string) => ["updates", "apt", "run", id] as const;
export const rebootImpactKey = ["updates", "apt", "rebootImpact"] as const;

/** While a run is going the page looks every few seconds; otherwise now and then (a reboot flag can appear on its own). */
const BUSY_MS = 2500;
const IDLE_MS = 30_000;

export function useAptStatus() {
	return useQuery({
		queryKey: aptStatusKey,
		queryFn: (): Promise<AptStatusView> =>
			trpcClient.updates.apt.status.query(),
		refetchInterval: (query) => (query.state.data?.running ? BUSY_MS : IDLE_MS),
	});
}

export function useAptRuns(busy: boolean) {
	return useQuery({
		queryKey: aptRunsKey,
		queryFn: (): Promise<AptRun[]> => trpcClient.updates.apt.runs.query(),
		refetchInterval: busy ? BUSY_MS : IDLE_MS,
	});
}

/** One run with its log; a run that is going is read again every few seconds. */
export function useAptRun(id: string, running: boolean) {
	return useQuery({
		queryKey: aptRunKey(id),
		queryFn: (): Promise<AptRunDetail> =>
			trpcClient.updates.apt.run.query({ id }),
		refetchInterval: running ? BUSY_MS : false,
	});
}

export function useRebootImpact(enabled: boolean) {
	return useQuery({
		queryKey: rebootImpactKey,
		queryFn: (): Promise<RebootImpact> =>
			trpcClient.updates.apt.rebootImpact.query(),
		enabled,
	});
}
