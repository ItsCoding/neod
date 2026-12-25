import { useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";

// What "Page writing" and "Weekly check" read. A night's run goes on by itself, so the state is read again while on screen.

export const writingKeys = {
	settings: ["memory", "writing", "settings"] as const,
	status: ["memory", "writing", "status"] as const,
	runs: ["memory", "writing", "runs"] as const,
	check: ["memory", "check"] as const,
};

const POLL_MS = 10_000;

export function useWritingSettings() {
	return useQuery({
		queryKey: writingKeys.settings,
		queryFn: () => trpcClient.memory.writing.get.query(),
	});
}

export function useWritingStatus() {
	const interval = useInFrontInterval(POLL_MS, writingKeys.status);
	return useQuery({
		queryKey: writingKeys.status,
		queryFn: () => trpcClient.memory.writing.status.query(),
		refetchInterval: interval,
	});
}

export function useRuns(on: boolean) {
	const interval = useInFrontInterval(POLL_MS, writingKeys.runs);
	return useQuery({
		queryKey: writingKeys.runs,
		queryFn: () => trpcClient.memory.writing.runs.query(),
		enabled: on,
		refetchInterval: interval,
	});
}

export function useCheckList(on = true) {
	const interval = useInFrontInterval(60_000, writingKeys.check);
	return useQuery({
		queryKey: writingKeys.check,
		queryFn: () => trpcClient.memory.check.list.query(),
		enabled: on,
		retry: false,
		refetchInterval: interval,
	});
}
