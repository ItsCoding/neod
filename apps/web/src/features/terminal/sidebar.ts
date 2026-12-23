import type { DeviceInfo, TerminalSession, TerminalTarget } from "@neo/shared";
import type { StatusKind } from "@/components/ui/status-dot";
import type {
	SidebarItem,
	SidebarSection,
} from "@/features/native/sidebar-model";
import { ANSWER_LABEL } from "./answer-words";
import { groupAnswer, groupSessions, type SessionGroup } from "./groups";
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
};

/**
 * The Terminal's sidebar (native UI spec 9.4): the overview with the number of sessions, New session, History of the session
 * on screen, then every session grouped by the machine it runs on with a state dot and the number of devices attached.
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
	const groups = groupSessions(sessions, targets).map(
		(group): SidebarSection => ({
			id: `target:${group.id}`,
			title: group.label,
			items: group.sessions.map((s) => {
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
			}),
			...footerOf(group),
		}),
	);
	return [{ id: "head", items: head }, ...groups];
}
