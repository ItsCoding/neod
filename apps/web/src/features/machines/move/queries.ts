import type { JobView, OriginalView } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";
import { isMoveKind } from "./model";

// Under `machines`, so what invalidates the machines after a move reads these again too.
export const originalsKey = ["machines", "originals"] as const;
export const moveJobsKey = ["machines", "moveJobs"] as const;

/** A move is started by any window or device, and the list is where the others learn of it. */
const JOBS_REFRESH_MS = 5000;

/** The originals that moves keep. The server answers only while there is a second box, so it is only asked then. */
export function useOriginals(enabled: boolean) {
	return useQuery({
		queryKey: originalsKey,
		queryFn: (): Promise<OriginalView[]> =>
			trpcClient.machines.originals.query(),
		enabled,
		refetchInterval: useInFrontInterval(JOBS_REFRESH_MS, originalsKey),
	});
}

/** The moves (and ways back) that run now. */
export function useMoveJobs(enabled: boolean) {
	return useQuery({
		queryKey: moveJobsKey,
		queryFn: async (): Promise<JobView[]> =>
			(await trpcClient.jobs.list.query({ active: true })).filter((j) =>
				isMoveKind(j.kind),
			),
		enabled,
		refetchInterval: useInFrontInterval(JOBS_REFRESH_MS, moveJobsKey),
	});
}
