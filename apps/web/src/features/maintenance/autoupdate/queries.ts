import type {
	AutoUpdateItemsView,
	AutoUpdateMountsView,
	AutoUpdateRunDetail,
	AutoUpdateRunView,
	VmSudoInfo,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";

export const autoUpdateKey = ["autoUpdate", "items"] as const;
export const runsKey = (itemId?: string) =>
	["autoUpdate", "runs", itemId ?? "all"] as const;
export const runKey = (runId: string) => ["autoUpdate", "run", runId] as const;
export const mountsKey = (itemId: string) =>
	["autoUpdate", "mounts", itemId] as const;
export const vmSudoKey = (itemId: string) =>
	["autoUpdate", "vmSudo", itemId] as const;

/** While a run goes the page looks every few seconds; otherwise now and then. */
const BUSY_MS = 3000;
const IDLE_MS = 30_000;

/** The feature is off (no `updates` feature, or no service): the page says so, an item page shows nothing. */
export const isUnavailable = (error: unknown) =>
	neoCode(error) === "UNAVAILABLE";

const retry = (count: number, error: unknown) =>
	!isUnavailable(error) && count < 2;

/** The defaults and every item with its effective settings, the hold and the last run. */
export function useAutoUpdate() {
	return useQuery({
		queryKey: autoUpdateKey,
		queryFn: (): Promise<AutoUpdateItemsView> =>
			trpcClient.autoUpdate.items.query(),
		retry,
		refetchInterval: (query) =>
			query.state.data?.items.some((i) => i.last && i.last.outcome === null)
				? BUSY_MS
				: IDLE_MS,
	});
}

/** The newest runs, of one item or of all of them. */
export function useAutoUpdateRuns(itemId?: string, limit = 20) {
	return useQuery({
		queryKey: [...runsKey(itemId), limit] as const,
		queryFn: (): Promise<AutoUpdateRunView[]> =>
			trpcClient.autoUpdate.runs.query({
				limit,
				...(itemId ? { itemId } : {}),
			}),
		retry,
		refetchInterval: (query) =>
			query.state.data?.some((r) => r.outcome === null) ? BUSY_MS : IDLE_MS,
	});
}

/** One run with its steps (read when the run is opened). */
export function useAutoUpdateRun(runId: string | null) {
	return useQuery({
		queryKey: runKey(runId ?? ""),
		enabled: runId !== null,
		queryFn: (): Promise<AutoUpdateRunDetail> =>
			trpcClient.autoUpdate.run.query({ runId: runId as string }),
		refetchInterval: (query) =>
			query.state.data && query.state.data.outcome === null ? BUSY_MS : false,
	});
}

/** What the pre-update backup of a stack can cover. */
export function useMounts(itemId: string, enabled: boolean) {
	return useQuery({
		queryKey: mountsKey(itemId),
		enabled,
		queryFn: (): Promise<AutoUpdateMountsView> =>
			trpcClient.autoUpdate.mounts.query({ itemId }),
	});
}

/** The account neo logs in to the VM with, the sudoers text for it, and the last check (the sudo card of a VM). */
export function useVmSudo(itemId: string, enabled: boolean) {
	return useQuery({
		queryKey: vmSudoKey(itemId),
		enabled,
		retry: false,
		queryFn: (): Promise<VmSudoInfo> =>
			trpcClient.autoUpdate.vmSudo.query({ itemId }),
	});
}
