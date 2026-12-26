import type { NeoRunLog, NeoUpdateRun, NeoUpdateState } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";

export const neoUpdateKey = ["neoUpdate", "get"] as const;
export const neoUpdateHistoryKey = ["neoUpdate", "history"] as const;

/**
 * Every 2 s while a run is going (the server restarts during it: the last answer stays shown) or the notes of skipped releases
 * are being loaded, else every 30 s.
 */
export function useNeoUpdateState() {
	return useQuery<NeoUpdateState>({
		queryKey: neoUpdateKey,
		queryFn: () => trpcClient.neoUpdate.get.query(),
		refetchInterval: (query) =>
			query.state.data?.active ||
			query.state.data?.feed.check?.candidate?.skipped?.releases.some(
				(r) => r.state === "loading",
			)
				? 2_000
				: 30_000,
		retry: false,
	});
}

export function useNeoUpdateHistory(enabled: boolean) {
	return useQuery<NeoUpdateRun[]>({
		queryKey: neoUpdateHistoryKey,
		queryFn: () => trpcClient.neoUpdate.history.query(),
		enabled,
		retry: false,
	});
}

/** The installer's log of the newest run; read again every 3 s while that run is going. */
export function useNeoRunLog(id: string | undefined, active: boolean) {
	return useQuery<NeoRunLog>({
		queryKey: ["neoUpdate", "log", id, active],
		queryFn: () => trpcClient.neoUpdate.log.query({ id: id as string }),
		enabled: id !== undefined,
		refetchInterval: active ? 3_000 : false,
		retry: false,
	});
}
