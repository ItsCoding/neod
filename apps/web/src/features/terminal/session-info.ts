import {
	isServerTarget,
	type SessionTitle,
	sessionTitles,
	type TerminalSession,
	type TerminalTarget,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { trpcClient } from "@/lib/trpc";
import { groupSessions, type SessionGroup } from "./groups";
import { targetsKey } from "./queries";
import { useServers } from "./servers/queries";
import {
	lostTmux,
	type ServerState,
	serverState,
} from "./servers/server-state";

/** The targets, asked for only when a session is not on the host: the host's label is known without them. */
const useTargets = (sessions: readonly TerminalSession[] | undefined) =>
	useQuery({
		queryKey: targetsKey,
		queryFn: () => trpcClient.terminal.targets.list.query(),
		staleTime: 15_000,
		enabled: !!sessions?.some((s) => s.target !== "host"),
	}).data;

export const labelFrom =
	(targets: readonly TerminalTarget[] | undefined) =>
	(target: string): string | undefined =>
		targets?.find((t) => t.id === target)?.label ??
		(target === "host" ? "This host" : undefined);

/**
 * What the sessions are called (`sessionTitles`). `ids`: the sessions that stand side by side (a window's tabs). A session
 * the list does not hold is called by its stored name.
 */
export function useSessionTitles(
	sessions: readonly TerminalSession[] | undefined,
	ids?: readonly string[],
): (session: TerminalSession) => SessionTitle {
	const targets = useTargets(sessions);
	const titles = sessionTitles(sessions ?? [], labelFrom(targets), ids);
	return (session) =>
		titles.get(session.id) ?? { name: session.name, full: session.name };
}

/** What a session's menu goes by: its group, and what neod knows of its saved server. */
export type SessionContext = {
	group: SessionGroup;
	server?: ServerState | undefined;
	/** The server lost tmux (`lostTmux`). */
	lost?: boolean | undefined;
};

export function useSessionContext(
	sessions: readonly TerminalSession[] | undefined,
): (session: TerminalSession) => SessionContext | undefined {
	const targets = useTargets(sessions);
	const servers = useServers(
		!!sessions?.some((s) => isServerTarget(s.target)),
	).data;
	const groups = groupSessions(sessions ?? [], targets);
	return (session) => {
		const group = groups.find((g) => g.id === session.target);
		if (!group) return;
		const server = servers?.find((s) => s.id === group.id);
		return {
			group,
			server: server
				? serverState(server, servers ?? [], Date.now())
				: undefined,
			lost: server !== undefined && lostTmux(server),
		};
	};
}
