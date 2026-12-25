import {
	type DeviceInfo,
	isServerTarget,
	type SshServerView,
	sessionTitles,
	type TerminalSession,
	type TerminalTarget,
} from "@neo/shared";
import { createElement, type ReactElement, type ReactNode } from "react";
import type { StatusKind } from "@/components/ui/status-dot";
import type {
	SidebarItem,
	SidebarSection,
} from "@/features/native/sidebar-model";
import { ANSWER_LABEL } from "./answer-words";
import { groupAnswer, groupSessions, type SessionGroup } from "./groups";
import { ownState, serverState } from "./servers/server-state";
import { labelFrom } from "./session-info";
import { dotKind, SilentMark } from "./TabStrip";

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

/**
 * The line under a machine's sessions: the box that is away, else how the target answers when not as usual, else why the machine
 * is not reached.
 */
function footerOf(group: SessionGroup): { footer?: string } {
	if (group.away) return { footer: `${group.away} is away` };
	const answering = groupAnswer(group);
	if (answering) return { footer: ANSWER_LABEL[answering.state] };
	return group.state === "online" ? {} : { footer: OFFLINE_NOTE[group.state] };
}

const attached = (session: TerminalSession): number =>
	(session.controller ? 1 : 0) + session.mirrors.length;

type Wrap = (row: ReactElement) => ReactNode;

/** The menus of the sidebar's rows and headings (`sidebar-menus.tsx`). */
export type SidebarMenus = {
	session(session: TerminalSession): Wrap;
	/** A machine's or a saved server's own row. */
	place(target: string): Wrap;
};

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
	menus?: SidebarMenus | undefined;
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
	const labelOf = labelFrom(targets);
	const titles = sessionTitles(
		sessions,
		(target) =>
			labelOf(target) ?? input.servers?.find((s) => s.id === target)?.name,
	);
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
			sub: current && titles.get(current.id)?.name,
			onSelect: () => onHistory(currentId),
		});
	}
	const colourOf = (id: string) =>
		input.servers?.find((s) => s.id === id)?.colour ??
		targets?.find((t) => t.id === id)?.colour;
	const item = (s: TerminalSession): SidebarItem => {
		const count = attached(s);
		const window = input.elsewhere?.(s.id);
		const title = titles.get(s.id);
		return {
			id: `session:${s.id}`,
			label: title?.name ?? s.name,
			...(title?.subtitle ? { sub: title.subtitle } : {}),
			href: href(`/terminal/${s.id}`),
			icon: "terminal" as const,
			colour: colourOf(s.target),
			// no dot of one that runs well for a session whose computer does not answer
			...(s.answering?.state === "silent"
				? { mark: createElement(SilentMark) }
				: { dot: dotOf(s, device) }),
			...(count > 0 ? { count } : {}),
			...(window === undefined ? {} : { tag: `Win ${window}` }),
			...(input.menus ? { menu: input.menus.session(s) } : {}),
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
				colour: colourOf(group.id),
				items: group.sessions.map(item),
				...(input.menus ? { menu: input.menus.place(group.id) } : {}),
				...footerOf(group),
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
				const group = grouped.find((g) => g.id === server.id);
				const own = group?.sessions;
				const state = serverState(server, servers, input.now ?? Date.now());
				// how it answers is said unless neod knows something of its sign-in
				const answering =
					group && !ownState(state) ? groupAnswer(group) : undefined;
				return {
					id: `server:${server.id}`,
					label: server.name,
					href: href(`/terminal/servers?server=${server.id}`),
					icon: "server" as const,
					colour: server.colour,
					...(answering?.state === "silent"
						? { mark: createElement(SilentMark) }
						: { dot: state.dot }),
					...(answering ? { sub: ANSWER_LABEL[answering.state] } : {}),
					...(own ? { children: own.map(item) } : {}),
					...(input.menus ? { menu: input.menus.place(server.id) } : {}),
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
