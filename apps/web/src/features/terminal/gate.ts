import {
	type AppId,
	isServerTarget,
	refusalMessage,
	type SshServerView,
	type TerminalSession,
	type TerminalTarget,
} from "@neo/shared";
import type { QueryClient } from "@tanstack/react-query";
import { type AccessMine, accessMineKey } from "@/features/access/keys";
import { targetsKey } from "./NewSessionDialog";
import { sessionsKey } from "./queries";
import { serversKey } from "./servers/queries";
import { serverState } from "./servers/server-state";

/**
 * What the network policy says about attaching to one session, asked before the socket opens (the server refuses a refused
 * upgrade with a bare 403, which the browser cannot tell from a server that is down):
 * - `null`: nothing in the way (or nothing known: the server decides);
 * - `wait`: the session list has not said which app the session belongs to yet;
 * - `refused`: the app is hidden or view only from here: the sentence, no retry;
 * - `server`: the session is on a saved server that neod starts nothing for until the owner acts: no socket meanwhile.
 */
export type SocketGate =
	| null
	| { state: "wait" }
	| { state: "refused"; app: AppId; message: string }
	| { state: "server"; message: string };

/** What the terminal socket asks before it connects. */
export type SocketGateControl = {
	check(): SocketGate;
	/** Reads `access.mine` again (the policy may have changed since it was read). */
	refresh(): Promise<void>;
	/** Changes when `check()` would answer differently, so the socket looks again. */
	key: string;
};

/**
 * The app of a session: the host's terminal, or the shells of a machine. A container is the host's terminal, except an app's own
 * dev container (the server says which in `terminal.targets.list`: `app`). A target that is not in the list is taken for a
 * machine's; the server decides again on every call.
 */
export const appOfSession = (
	target: string | undefined,
	targets?: readonly TerminalTarget[],
): AppId => {
	if (target === undefined || target === "host") return "hostTerminal";
	const known = targets?.find((t) => t.id === target);
	if (known?.kind === "container") return known.app ?? "hostTerminal";
	// a box's shell is the box's login user, who has sudo like the host's: the host terminal's rules
	if (known?.kind === "box") return "hostTerminal";
	return "shells";
};

/** Reads the cache (`access.mine`, the session list) the way the page last saw them. */
export function checkGate(
	queryClient: QueryClient,
	sessionId: string,
): SocketGate {
	return (
		accessGate(queryClient, sessionId) ?? serverGate(queryClient, sessionId)
	);
}

function serverGate(queryClient: QueryClient, sessionId: string): SocketGate {
	const sessions = queryClient.getQueryData<TerminalSession[]>(sessionsKey);
	// Which computer the session is on is not known yet, so neither is whether neod may try it.
	if (!sessions)
		return queryClient.getQueryState(sessionsKey)?.status === "error"
			? null
			: { state: "wait" };
	const target = sessions.find((s) => s.id === sessionId)?.target;
	if (!target || !isServerTarget(target)) return null;
	const servers = queryClient.getQueryData<SshServerView[]>(serversKey);
	// Not read yet: a tab does not try what neod may have to hold back. A list that cannot be read leaves it to the server.
	if (!servers)
		return queryClient.getQueryState(serversKey)?.status === "error"
			? null
			: { state: "wait" };
	const server = servers.find((s) => s.id === target);
	if (!server) return null;
	const state = serverState(server, servers, Date.now());
	return state.blocked
		? { state: "server", message: state.text ?? state.line }
		: null;
}

function accessGate(queryClient: QueryClient, sessionId: string): SocketGate {
	const mine = queryClient.getQueryData<AccessMine>(accessMineKey);
	// No access answer (no provider, or the server could not say): the server decides.
	if (!mine) return null;
	const sessions = queryClient.getQueryData<TerminalSession[]>(sessionsKey);
	if (sessions === undefined) {
		return queryClient.getQueryState(sessionsKey)?.status === "error"
			? gateOf(mine, "hostTerminal")
			: { state: "wait" };
	}
	const listed = sessions.find((s) => s.id === sessionId);
	// A session the list does not know is judged as the host's, as the server does.
	return gateOf(
		mine,
		appOfSession(
			listed?.target,
			queryClient.getQueryData<TerminalTarget[]>(targetsKey),
		),
	);
}

function gateOf(mine: AccessMine, app: AppId): SocketGate {
	const level = mine.levels[app];
	const network = mine.network;
	if (level === "hidden")
		return {
			state: "refused",
			app,
			message: refusalMessage(app, network, "hidden"),
		};
	if (level === "view")
		return {
			state: "refused",
			app,
			message: refusalMessage(app, network, "view"),
		};
	return null;
}
