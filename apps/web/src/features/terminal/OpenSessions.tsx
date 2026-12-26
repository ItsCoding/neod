import {
	type DeviceInfo,
	isServerTarget,
	type SessionTitle,
	type SshServerView,
	type TerminalSession,
	type TerminalTarget,
} from "@neo/shared";
import { useQueries } from "@tanstack/react-query";
import clsx from "clsx";
import { useState } from "react";
import { colourMark } from "@/components/colour";
import { Icon, type IconName } from "@/components/icons";
import { NavLink, useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { RightClickMenu } from "@/components/ui/context-menu";
import { Kebab, type MenuItem } from "@/components/ui/menu";
import { useToast } from "@/components/ui/toast";
import { useAccess } from "@/features/access/useAccess";
import { trpcClient } from "@/lib/trpc";
import { useWindowVisible } from "@/lib/window";
import { AnswerBadge } from "./AnswerTag";
import { answerText } from "./answer-words";
import { type GroupState, groupAnswer, type SessionGroup } from "./groups";
import { appOfTarget } from "./new-session";
import {
	type ClaudeSays,
	detailOf,
	placesOf,
	rowStand,
	span,
} from "./open-sessions";
import {
	lostTmux,
	ownState,
	type ServerState,
	serverState,
} from "./servers/server-state";
import { useSessionTitles } from "./session-info";
import {
	reachOf,
	type SessionEntryId,
	sessionEntries,
	toMenuItems,
} from "./session-menu";
import { dotKind } from "./TabStrip";
import { useTerminalWindow } from "./useTerminalWindow";
import "./open.css";

/** The picture of a kind of place; its colour is the target's own where it has one. */
export const KIND_ICON: Record<SessionGroup["kind"], IconName> = {
	host: "hard-drive",
	vm: "monitor",
	container: "container",
	box: "box",
	server: "server",
};

const OFFLINE_NOTE: Record<Exclude<GroupState, "online">, string> = {
	stopped:
		"The machine is stopped. Its sessions may still be there when it starts again; they can be opened then.",
	unreachable:
		"neod cannot reach this machine. Its sessions may still be running there. Forget removes them from this list only.",
	unknown:
		"neod no longer lists this machine. Forget removes its sessions from this list only; nothing is stopped.",
};

export type RowHandlers = {
	onOpen: (session: TerminalSession) => void;
	/** Absent where there are no windows. */
	onOpenWindow?: (session: TerminalSession) => void;
	onRename: (session: TerminalSession) => void;
	onDetach: (session: TerminalSession) => void;
	onKill: (session: TerminalSession) => void;
	onForget: (session: TerminalSession) => void;
	onRemove: (session: TerminalSession) => void;
};

/** Why nothing of a place can be opened, in full; null where it can. */
function placeNote(
	group: SessionGroup,
	server: ServerState | undefined,
	lost: boolean,
): string | null {
	if (group.away && group.state !== "online")
		return `${group.away} is away, so neod cannot reach this machine. Its sessions and its terminal access are kept; they are there again when the box is back. Forget removes the sessions from this list only.`;
	if (
		lost &&
		!(server && ownState(server)) &&
		group.sessions.some((s) => s.state === "running" && !s.kept)
	)
		return `tmux was not found on ${group.label}. The sessions that were in it are kept, but cannot be opened until tmux is there again and the server has been tested.`;
	const answering = server && ownState(server) ? undefined : groupAnswer(group);
	if (answering) return answerText(answering, group.label);
	if (server) return server.condition === "reached" ? null : server.text;
	return group.state === "online" ? null : OFFLINE_NOTE[group.state];
}

/**
 * What Claude Code says of each session it can run in (host, machine, saved server), every 15 seconds while the screen
 * is on show. A network that may not use a shell there asks nothing: the server would refuse and audit each call.
 */
function useClaudeStates(
	sessions: readonly TerminalSession[],
	targets: readonly TerminalTarget[] | undefined,
): Map<string, ClaudeSays> {
	const levels = useAccess()?.levels;
	const visible = useWindowVisible();
	const mayShell = (id: string) => {
		const level =
			levels?.[
				appOfTarget(
					id,
					targets?.find((t) => t.id === id),
				)
			];
		// undefined where the server could not say: it decides
		return level === undefined || level === "full";
	};
	const asked = sessions.filter(
		(s) =>
			!s.kept &&
			(s.target === "host" ||
				isServerTarget(s.target) ||
				targets?.find((t) => t.id === s.target)?.kind === "vm") &&
			mayShell(s.target),
	);
	const answers = useQueries({
		queries: asked.map((s) => ({
			// its own key: the session's screen asks otherwise (it has an away server tried again)
			queryKey: ["terminal", "claude", "glance", s.id],
			queryFn: () =>
				trpcClient.terminal.claude.probe.query({ id: s.id, glance: true }),
			retry: false,
			// rests while the window is minimized or the tab hidden, and looks at once when it is back
			enabled: visible,
			staleTime: 0,
			refetchOnWindowFocus: "always" as const,
			refetchInterval: 15_000,
		})),
	});
	return new Map(
		asked.map((s, i) => {
			const answer = answers[i]?.data;
			return [s.id, answer?.present ? answer.state : null];
		}),
	);
}

type Entry = {
	session: TerminalSession;
	title: SessionTitle;
	group: SessionGroup;
	colour: SessionGroup["colour"];
	server: ServerState | undefined;
	lost: boolean;
	claude: ClaudeSays;
	unreachable: string | undefined;
	/** It, or all of its place, is slow or does not answer. */
	answering: TerminalSession["answering"];
	/** The sentence about its place. */
	note: string | null;
};

function Row({
	entry,
	device,
	now,
	handlers,
	waiting,
	noted,
}: {
	entry: Entry;
	device: DeviceInfo;
	now: number;
	handlers: RowHandlers;
	/** Claude Code waits for the owner here. */
	waiting: boolean;
	/** The sentence about its place is said here: on the first row of that place only. */
	noted: boolean;
}) {
	const { session, title, group, server, lost, claude, unreachable } = entry;
	const { answering } = entry;
	const win = useTerminalWindow();
	const go = useGo();
	const toast = useToast();
	const windowNumber = win.windowOf(session.id);
	const elsewhere = win.ownerElsewhere(session.id);
	const at = `/terminal/${session.id}`;
	const kind = dotKind(session, device);
	const { offline, noAttach } = reachOf(session, group, server, lost);
	const run: Record<SessionEntryId, () => void> = {
		open: () => handlers.onOpen(session),
		"open-window": () => handlers.onOpenWindow?.(session),
		rename: () => handlers.onRename(session),
		detach: () => handlers.onDetach(session),
		kill: () => handlers.onKill(session),
		forget: () => handlers.onForget(session),
		remove: () => handlers.onRemove(session),
	};
	const entries = sessionEntries({
		session,
		group,
		server,
		lost,
		device,
		place: "row",
		newWindow: handlers.onOpenWindow !== undefined,
	});
	const menu = toMenuItems(entries, (id) => run[id]());
	// what the old row had as buttons and links: take over, mirror, the history
	if (!offline && !noAttach) {
		const to = (label: string, path: string): MenuItem => ({
			label,
			onSelect: () => go(win.href(path)),
		});
		const more: MenuItem[] = [
			...(kind === "else" || kind === "mirror"
				? [to("Take over", `${at}?takeover=true`)]
				: []),
			...(kind === "else" ? [to("Mirror", `${at}?mode=mirror`)] : []),
			to("History", `${at}?history=true`),
		];
		const after = menu.findIndex(
			(item) => "label" in item && item.label === "Rename…",
		);
		menu.splice(after < 0 ? menu.length : after, 0, ...more);
	}
	const stand = rowStand({ session, device, now, claude, unreachable });
	const { place, what } = detailOf(
		session,
		group.kind === "container" && title.name.startsWith(group.label)
			? "Container"
			: group.label,
	);
	const waited = span(session.lastActivityAt, now);
	const row = (
		<li className="trm-s">
			<NavLink
				href={win.href(kind === "mirror" ? `${at}?mode=mirror` : at)}
				className="trm-s-a"
				onClick={() => {
					// a session lives in one window: opening it here brings that one forward, and says so
					if (elsewhere)
						toast(`“${title.name}” is open in Window ${elsewhere.number}`);
				}}
			>
				<span
					className={clsx("trm-s-tile", `is-${group.kind}`)}
					{...colourMark(entry.colour)}
				>
					<Icon name={KIND_ICON[group.kind]} />
				</span>
				<span className="trm-s-m">
					<span className="trm-s-n">
						<b>{title.name}</b>
						{windowNumber === undefined ? null : (
							<Badge kind="outline">{`Window ${windowNumber}`}</Badge>
						)}
						{session.kept ? <Badge kind="outline">in neod</Badge> : null}
					</span>
					<span className="trm-s-l">
						{place}
						{/* a box that is away but left an address: its sessions are still tried */}
						{group.away && !unreachable ? ` · ${group.away} is away` : null}
						{waiting ? (
							" · Claude Code asks you something"
						) : what ? (
							<>
								{" · "}
								<span className="mono">{what}</span>
							</>
						) : null}
					</span>
					{noted && entry.note ? (
						<span className="trm-s-note">{entry.note}</span>
					) : null}
				</span>
				{unreachable || waiting ? null : (
					// what the eye finds under the mouse or the focus: the row is the link
					<span className="trm-s-open" aria-hidden="true">
						Open
					</span>
				)}
				{answering ? (
					<AnswerBadge answer={answering} />
				) : (
					<span className={`trm-s-st is-${waiting ? "warn" : stand.tone}`}>
						<i />
						{waiting ? waited || "now" : stand.text}
					</span>
				)}
			</NavLink>
			<Kebab items={menu} label={`More actions for ${title.name}`} />
		</li>
	);
	return <RightClickMenu items={menu}>{row}</RightClickMenu>;
}

/**
 * The open sessions, calm: what waits for the owner first, then the rest, filtered by place. Where a row's place cannot be
 * reached, the row says so.
 */
export function OpenSessions({
	groups,
	device,
	now,
	handlers,
	servers,
	targets,
}: {
	/** The running sessions, by place. */
	groups: SessionGroup[];
	device: DeviceInfo;
	now: number;
	handlers: RowHandlers;
	/** The saved servers, for the state and colour of their places. */
	servers?: readonly SshServerView[] | undefined;
	targets: readonly TerminalTarget[] | undefined;
}) {
	const titleOf = useSessionTitles(groups.flatMap((group) => group.sessions));
	const [filter, setFilter] = useState<string>();

	const placed = groups.flatMap((group) => {
		const view = servers?.find((s) => s.id === group.id);
		const server = view ? serverState(view, servers ?? [], now) : undefined;
		const lost = view !== undefined && lostTmux(view);
		const note = placeNote(group, server, lost);
		// what neod knows of a server's sign-in stands alone
		const all = server && ownState(server) ? undefined : groupAnswer(group);
		return group.sessions.map((session) => {
			const { offline, noAttach } = reachOf(session, group, server, lost);
			const unreachable = offline
				? group.away
					? "Box away"
					: group.state === "stopped"
						? "Machine off"
						: group.state === "unknown"
							? "Not available"
							: (server?.line ?? "Not reachable")
				: noAttach || (server && ownState(server))
					? server?.line
					: undefined;
			return {
				session,
				title: titleOf(session),
				group,
				// the saved servers' list is the fresher one: it is read again every 15 s
				colour: view?.colour ?? group.colour,
				server,
				lost,
				unreachable,
				answering:
					unreachable || (server && ownState(server))
						? undefined
						: (all ?? session.answering),
				note,
			};
		});
	});
	// a place that is off, silent or waits for a sign-in is not asked about Claude Code
	const claude = useClaudeStates(
		placed
			.filter((e) => !e.unreachable && e.answering?.state !== "silent")
			.map((e) => e.session),
		targets,
	);
	const entries: Entry[] = placed.map((entry) => ({
		...entry,
		claude: claude.get(entry.session.id),
	}));
	const waits = (entry: Entry) =>
		entry.claude === "waiting" && !entry.unreachable;
	const waiting = entries.filter(waits);
	const open = entries.filter((entry) => !waits(entry));
	const places = placesOf(
		open.map((entry) => entry.session),
		(target) => groups.find((g) => g.id === target)?.label ?? target,
	);
	const picked = places.some((p) => p.id === filter) ? filter : undefined;
	const shown = picked
		? open.filter((entry) => entry.session.target === picked)
		: open;

	const rows = (list: Entry[], isWaiting: boolean) =>
		list.map((entry, i) => (
			<Row
				key={entry.session.id}
				entry={entry}
				device={device}
				now={now}
				handlers={handlers}
				waiting={isWaiting}
				noted={
					list.findIndex((other) => other.note && other.note === entry.note) ===
					i
				}
			/>
		));

	return (
		<>
			{waiting.length ? (
				<section className="trm-sec" aria-label="Waiting for you">
					<div className="trm-sec-h">
						<h2>Waiting for you</h2>
						<span className="trm-sec-n">{waiting.length}</span>
					</div>
					<ul className="trm-list is-waiting">{rows(waiting, true)}</ul>
				</section>
			) : null}
			{open.length ? (
				<section className="trm-sec" aria-label="Open">
					<div className="trm-sec-h">
						<h2>Open</h2>
						<span className="trm-sec-n">{open.length}</span>
						{places.length > 1 ? (
							<fieldset className="trm-chips" aria-label="Show one place">
								<button
									type="button"
									className="trm-chip"
									aria-pressed={!picked}
									onClick={() => setFilter(undefined)}
								>
									All
								</button>
								{places.map((place) => (
									<button
										key={place.id}
										type="button"
										className="trm-chip"
										aria-pressed={picked === place.id}
										onClick={() => setFilter(place.id)}
									>
										{place.label} <span>{place.count}</span>
									</button>
								))}
							</fieldset>
						) : null}
					</div>
					<ul className="trm-list">{rows(shown, false)}</ul>
				</section>
			) : null}
		</>
	);
}
