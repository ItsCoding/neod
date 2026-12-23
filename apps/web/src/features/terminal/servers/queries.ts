import { type Color, isServerTarget, type TerminalSession } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { useAccess } from "@/features/access/useAccess";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { targetsKey } from "../NewSessionDialog";

export const serversKey = ["terminal", "servers"] as const;

/**
 * Whether the screens for saved servers are offered: switched on (`terminal.servers`), and shells are not hidden from this
 * network, where every call behind them is refused.
 */
export const useServersFeature = (): boolean => {
	const on = useFeatures()?.includes("terminal.servers") ?? false;
	return useAccess()?.levels?.shells !== "hidden" && on;
};

/**
 * The saved servers. Whether one is reached, refused or blocked changes without the browser doing anything, so the list is
 * read again while something shows it. No call that carries a password goes through the query cache: those are made with
 * `trpcClient` directly, so TanStack keeps none of their variables.
 */
export function useServers(enabled = true) {
	return useQuery({
		queryKey: serversKey,
		queryFn: () => trpcClient.sshServers.list.query(),
		enabled,
		refetchInterval: 15_000,
	});
}

/** Read again what a change of a server touches: the list of servers and the targets a session can start on. */
export function useRefreshServers() {
	const queryClient = useQueryClient();
	return useCallback(
		() =>
			Promise.all([
				queryClient.invalidateQueries({ queryKey: serversKey }),
				queryClient.invalidateQueries({ queryKey: targetsKey }),
			]),
		[queryClient],
	);
}

/** Now, to the quarter minute: keeps the "2 min ago" lines current. */
export function useNow(intervalMs = 15_000) {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), intervalMs);
		return () => clearInterval(timer);
	}, [intervalMs]);
	return now;
}

/** The colour of a saved server's tabs; the targets are read only when a session is on one. */
export function useServerColours(
	sessions: readonly TerminalSession[] | undefined,
): (target: string) => Color | undefined {
	const targets = useQuery({
		queryKey: targetsKey,
		queryFn: () => trpcClient.terminal.targets.list.query(),
		enabled: !!sessions?.some((s) => isServerTarget(s.target)),
		staleTime: 15_000,
	}).data;
	return useCallback(
		// the server sends a colour for other targets too; their tabs do not show one yet
		(target: string) =>
			targets?.find((t) => t.id === target && t.kind === "server")?.colour,
		[targets],
	);
}
