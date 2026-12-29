import type {
	FirstStart,
	Machine,
	MachineDetail,
	MachinesEvent,
} from "@neo/shared";
import { type QueryClient, useQuery } from "@tanstack/react-query";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { useInFront } from "@/lib/visible-interval";

export const detailKey = (name: string) =>
	["machines", "detail", name] as const;

export const snapshotsKey = (name: string) =>
	["machines", "snapshots", name] as const;

/** `machines.terminal.status`: whether neod has terminal access to a machine, and as whom. */
export const terminalAccessKey = (name: string) =>
	["machines", "terminal", name] as const;

const FIRST_START_REFRESH_MS = 10_000;
const FIRST_START_LATER_MS = 60_000;

/**
 * How soon the state of a first start is to be read again. One that was given or failed can still change: neod looks at it for a day more
 * (a machine that restarts slowly, a guest agent that comes later).
 */
function firstStartRefresh(first: FirstStart | undefined): number | false {
	if (first?.state === "waiting") return FIRST_START_REFRESH_MS;
	return first?.state === "failed" ||
		(first?.state === "given" && first.way !== "by-hand")
		? FIRST_START_LATER_MS
		: false;
}

/**
 * `machines.get` for one machine. Live fields come from `machines.watch` through `mergeIntoDetails`; how far a first start is does not, so
 * it is asked for while that may change.
 */
export function useMachineDetail(name: string) {
	const front = useInFront();
	return useQuery({
		queryKey: detailKey(name),
		queryFn: (): Promise<MachineDetail> =>
			trpcClient.machines.get.query({ name }),
		// A machine that was never there is a 404 answer, not a retry case.
		retry: false,
		refetchInterval: (query) =>
			front ? firstStartRefresh(query.state.data?.firstStart) : false,
	});
}

/** The features list (`features.list`), shared with the shell's query. */
export function useFeatureIds() {
	return useQuery({
		queryKey: ["features"],
		queryFn: () => trpcClient.features.list.query(),
	});
}

/** The server's message of a failed call, or a plain fallback when the call never reached it. */
export function messageOf(
	error: unknown,
	fallback = "The change did not apply. Try again.",
) {
	return errorText(error, fallback);
}

function mergeOne(queryClient: QueryClient, machine: Machine) {
	const queryKey = detailKey(machine.name);
	const before = queryClient.getQueryData<MachineDetail>(queryKey);
	if (!before) return;
	queryClient.setQueryData<MachineDetail>(queryKey, { ...before, ...machine });
	// a start or stop settles what waited for one (pending changes, freed memory), which only `machines.get` knows
	if (before.state !== machine.state)
		void queryClient.invalidateQueries({ queryKey });
}

/**
 * Applies a `machines.watch` event to the open machine details: the list fields (state, IP, usage) are merged in
 * place, so an open detail page follows the machine without a refetch (but for a start or a stop). Hardware, disks and snapshots still come from
 * `machines.get`, which the mutations invalidate.
 */
export function mergeIntoDetails(
	queryClient: QueryClient,
	event: MachinesEvent,
) {
	if (event.kind === "upsert") mergeOne(queryClient, event.machine);
	if (event.kind === "snapshot") {
		for (const machine of event.machines) mergeOne(queryClient, machine);
	}
}
