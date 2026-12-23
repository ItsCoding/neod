import {
	type DeviceInfo,
	isServerTarget,
	type SshServerView,
	type TerminalSession,
	type TerminalTarget,
} from "@neo/shared";
import type { StatusKind } from "@/components/ui/status-dot";
import type {
	SidebarItem,
	SidebarSection,
} from "@/features/native/sidebar-model";
import { ANSWER_LABEL } from "./answer-words";
import { groupSessions, type SessionGroup } from "./groups";
import { ownState, serverState } from "./servers/server-state";
import { dotKind } from "./TabStrip";

/** Why a machine's sessions cannot be opened right now (the manager says the same under the group). */
const OFFLINE_NOTE: Record<Exclude<SessionGroup["state"], "online">, string> = {
	stopped: "Stopped",
	unreachable: "Not reachable",
	unknown: "Not available",
};

/** The state dot of a session in the sidebar: this device controls it, another does, this one mirrors it, nobody, or it ended. */
function dotOf(session: TerminalSession, device: DeviceInfo): StatusKind {
	if (session.state === "ended") return "stopped";
	switch (dotKind(session, device)) {
		case "here":
			return "running";
		case "else":
			return "warn";
		case "mirror":
			return "info";
		default:
			return "neutral";
	}
}

/** How a target answers, when not as usual, stands in place of the note about a machine that is not reached. */
function answerFooter(group: SessionGroup): { footer?: string } {
	const answering = group.sessions.find((s) => s.answering)?.answering;
	return answering ? { footer: ANSWER_LABEL[answering.state] } : {};
}

const attached = (session: TerminalSession): number =>
	(session.controller ? 1 : 0) + session.mirrors.length;

export type TerminalSidebarInput = {
	sessions: readonly TerminalSession[];
	/** Undefined until the server has answered; a group is then named by its id. */
	targets: readonly TerminalTarget[] | undefined;
	device: DeviceInfo;
	/** The session on screen, if the window shows one. */
	currentId: string | undefined;
	/** Opens the history of a session over its canvas. */
	onHistory(id: string): void;
	/** A Terminal address as this window writes it (`useTerminalWindow`); default: as given. */
	href?: (path: string) => string;
	/** The number of the other window that holds a session, if one does. */
	elsewhere?: (id: string) => number | undefined;
	/** The saved servers, when their screens are switched on: each is listed, with its sessions under it. */
	servers?: readonly SshServerView[] | undefined;
	now?: number;
};

/**
 * The Terminal's sidebar (native UI spec 9.4): the overview with the number of sessions, New session, History of the session
 * on screen, then every session grouped by the machine it runs on with a state dot and the number of devices attached; the
 * saved servers last, each with its own state dot.
 */
export function terminalSidebar(input: TerminalSidebarInput): SidebarSection[] {
	const { sessions, targets, device, currentId, onHistory } = input;
	const href = input.href ?? ((path: string) => path);
	const current = currentId
		? sessions.find((s) => s.id === currentId)
		: undefined;
	const head: SidebarItem[] = [
		{
			id: "sessions",
			label: "All sessions",
			href: href("/terminal/sessions"),
			icon: "list",
			count: sessions.length,
		},
		{
			id: "new",
			label: "New session",
			href: href("/terminal/new"),
			icon: "plus",
		},
	];
	if (currentId) {
		head.push({
			id: "history",
			label: "History",
			icon: "history",
			sub: current?.name,
			onSelect: () => onHistory(currentId),
		});
	}
	const item = (s: TerminalSession): SidebarItem => {
		const count = attached(s);
		const window = input.elsewhere?.(s.id);
		return {
			id: `session:${s.id}`,
			label: s.name,
			href: href(`/terminal/${s.id}`),
			icon: "terminal" as const,
			dot: dotOf(s, device),
			...(count > 0 ? { count } : {}),
			...(window === undefined ? {} : { tag: `Win ${window}` }),
		};
	};
	const { servers } = input;
	const grouped = groupSessions(sessions, targets);
	const groups = grouped
		.filter((group) => !servers || !isServerTarget(group.id))
		.map(
			(group): SidebarSection => ({
				id: `target:${group.id}`,
				title: group.label,
				items: group.sessions.map(item),
				...(group.state === "online"
					? {}
					: {
							footer: group.away
								? `${group.away} is away`
								: OFFLINE_NOTE[group.state],
						}),
				...(group.away ? {} : answerFooter(group)),
			}),
		);
	if (!servers) return [{ id: "head", items: head }, ...groups];
	head.splice(2, 0, {
		id: "servers",
		label: "Servers",
		href: href("/terminal/servers"),
		icon: "server",
	});
	const saved: SidebarSection = {
		id: "servers",
		title: "Servers",
		items: [
			...servers.map((server): SidebarItem => {
				const own = grouped.find((g) => g.id === server.id)?.sessions;
				const state = serverState(server, servers, input.now ?? Date.now());
				// how it answers is said unless neod knows something of its sign-in
				const answering = ownState(state)
					? undefined
					: own?.find((s) => s.answering)?.answering;
				return {
					id: `server:${server.id}`,
					label: server.name,
					href: href(`/terminal/servers?server=${server.id}`),
					icon: "server" as const,
					dot: state.dot,
					...(answering ? { sub: ANSWER_LABEL[answering.state] } : {}),
					...(own ? { children: own.map(item) } : {}),
				};
			}),
			{
				id: "add-server",
				label: "Add a server…",
				href: href("/terminal/servers?add=true"),
				icon: "plus",
			},
		],
	};
	return [{ id: "head", items: head }, ...groups, saved];
}
