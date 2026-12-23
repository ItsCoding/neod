import type {
	BoxId,
	HwCompare,
	HwPart,
	HwPlan,
	HwProgress,
	HwRun,
} from "@neo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";

// The calls of the hardware check (`hwcheck.*`, apps/server/src/routers/hwcheck.ts) as queries. The check itself runs on the box and
// in the server's job; the screens only ask how far it is (every 2 s while one runs) and read what it left.

/** How often the progress of a running check is read, and how often a box with none is looked at. */
export const STATUS_MS = 2_000;
const IDLE_MS = 15_000;

export const hwKeys = {
	plan: (box: BoxId, parts: readonly HwPart[]) =>
		["hwcheck", "plan", box, [...parts].sort().join(",")] as const,
	status: (box: BoxId) => ["hwcheck", "status", box] as const,
	history: (box: BoxId | undefined, limit: number) =>
		["hwcheck", "history", box ?? "all", limit] as const,
	run: (id: string) => ["hwcheck", "run", id] as const,
	compare: (a: string, b: string) => ["hwcheck", "compare", a, b] as const,
};

/** What a check of these parts would do and write on the box, and why it cannot start now. Changes nothing on the box. */
export function useHwPlan(
	box: BoxId,
	parts: readonly HwPart[],
	enabled = true,
) {
	return useQuery({
		queryKey: hwKeys.plan(box, parts),
		queryFn: (): Promise<HwPlan> =>
			trpcClient.hwcheck.prepare.query({
				box,
				parts: [...parts],
				disk: "quick",
			}),
		enabled: enabled && parts.length > 0,
		// the plan of the same box stays while another set of parts is read; the plan of ANOTHER box never does
		placeholderData: (previous, previousQuery) =>
			previousQuery?.queryKey[2] === box ? previous : undefined,
		// the answer says what is installed and who is busy: look again now and then, and whenever the page is shown again
		refetchInterval: IDLE_MS,
		staleTime: 0,
	});
}

/** How far the check on a box is; null when none runs. Reads every 2 s while one does. */
export function useHwStatus(box: BoxId, enabled = true) {
	return useQuery({
		queryKey: hwKeys.status(box),
		queryFn: (): Promise<HwProgress | null> =>
			trpcClient.hwcheck.status.query({ box }),
		enabled,
		refetchInterval: (query) => (query.state.data ? STATUS_MS : IDLE_MS),
		staleTime: 0,
	});
}

/** The saved results, newest first: of one box, or of all. */
export function useHwHistory(
	box: BoxId | undefined,
	limit = 30,
	enabled = true,
) {
	return useQuery({
		queryKey: hwKeys.history(box, limit),
		queryFn: (): Promise<HwRun[]> =>
			trpcClient.hwcheck.history.query({ ...(box ? { box } : {}), limit }),
		enabled,
		staleTime: 0,
	});
}

export function useHwRun(id: string | undefined) {
	return useQuery({
		queryKey: hwKeys.run(id ?? "none"),
		queryFn: (): Promise<HwRun> =>
			trpcClient.hwcheck.get.query({ id: id as string }),
		enabled: id !== undefined,
		// a run that is still going changes; one that ended does not
		refetchInterval: (query) =>
			query.state.data?.state === "running" ? STATUS_MS : false,
	});
}

export function useHwCompare(a: string, b: string | undefined) {
	return useQuery({
		queryKey: hwKeys.compare(a, b ?? "none"),
		queryFn: (): Promise<HwCompare> =>
			trpcClient.hwcheck.compare.query({ a, b: b as string }),
		enabled: b !== undefined,
	});
}

export function useCancelHwCheck(box: BoxId) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: () => trpcClient.hwcheck.cancel.mutate({ box }),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: hwKeys.status(box) }),
	});
}
