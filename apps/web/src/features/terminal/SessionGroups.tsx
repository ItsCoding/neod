import type {
	DeviceInfo,
	SessionTitle,
	SshServerView,
	TerminalSession,
} from "@neo/shared";
import type { ReactNode } from "react";
import { colourMark } from "@/components/colour";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { RightClickMenu } from "@/components/ui/context-menu";
import { Kebab } from "@/components/ui/menu";
import { useToast } from "@/components/ui/toast";
import { ago } from "@/lib/ago";
import { AnswerBadge } from "./AnswerTag";
import { answerText } from "./answer-words";
import { type GroupState, groupAnswer, type SessionGroup } from "./groups";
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
import { STATUS_LABEL, sessionStatus } from "./status";
import { dotKind, SessionDot } from "./TabStrip";
import { useTerminalWindow } from "./useTerminalWindow";

/** Controller, mirror and state badges of one session, as this device sees it. */
export function RoleBadges({
	session,
	device,
}: {
	session: TerminalSession;
	device: DeviceInfo;
}) {
	const kind = dotKind(session, device);
	const { controller, mirrors } = session;
	return (
		<span className="trm-state">
			<SessionDot session={session} device={device} />
			{controller ? (
				<Badge kind={kind === "here" ? "success" : "warn"}>
					{kind === "here"
						? "Controller: this device"
						: `Controller: ${controller.device.label}`}
				</Badge>
			) : (
				<Badge>{STATUS_LABEL.waiting}</Badge>
			)}
			{kind === "mirror" ? (
				<Badge kind="info">Mirror: this device</Badge>
			) : null}
			{mirrors.length ? (
				<Badge>{`${mirrors.length} mirror${mirrors.length === 1 ? "" : "s"}`}</Badge>
			) : null}
		</span>
	);
}

export type RowAction = {
	label: string;
	href: string;
	primary: boolean;
};

/** The links a running row offers. A session someone else controls is taken over or mirrored, never just opened. */
export function rowActions(
	session: TerminalSession,
	device: DeviceInfo,
): RowAction[] {
	if (session.state === "ended") return [];
	const at = `/terminal/${session.id}`;
	const take = {
		label: "Take over",
		href: `${at}?takeover=true`,
		primary: true,
	};
	const mirror = { label: "Mirror", href: `${at}?mode=mirror`, primary: false };
	switch (dotKind(session, device)) {
		case "here":
			return [{ label: "Open", href: at, primary: true }];
		case "mirror":
			return [
				{ label: "Open", href: `${at}?mode=mirror`, primary: false },
				take,
			];
		case "else":
			return [take, mirror];
		default:
			return [{ label: "Attach", href: at, primary: true }];
	}
}

/** Every device attached to a session: the controller, then the mirrors. */
export function attachmentsOf(session: TerminalSession) {
	return session.controller
		? [session.controller, ...session.mirrors]
		: session.mirrors;
}

export function attachedTo(session: TerminalSession): boolean {
	return attachmentsOf(session).length > 0;
}

/** `/terminal/new` with the machine and directory of a session, to start a fresh one in its place. */
export const startHereHref = (session: TerminalSession): string => {
	const query = new URLSearchParams({ target: session.target });
	if (session.cwd.startsWith("/")) query.set("cwd", session.cwd);
	return `/terminal/new?${query.toString()}`;
};

const GROUP_ICON = {
	host: "server",
	vm: "monitor",
	container: "container",
	box: "box",
	server: "server",
} as const;
const GROUP_KIND = {
	host: "Host",
	vm: "Virtual machine",
	container: "Container",
	box: "Other computer",
	server: "Server",
} as const;

const STATE_BADGE: Record<
	Exclude<GroupState, "online">,
	{ kind: "stopped" | "warn"; label: string }
> = {
	stopped: { kind: "stopped", label: "Stopped" },
	unreachable: { kind: "warn", label: "Unreachable" },
	unknown: { kind: "warn", label: "Not available" },
};

const DOT_BADGE = {
	running: "success",
	warn: "warn",
	error: "warn",
	neutral: "outline",
	stopped: "stopped",
	info: "info",
} as const;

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
	onClearEnded: (group: SessionGroup) => void;
};

function Row({
	session,
	title,
	group,
	device,
	now,
	handlers,
	server,
	lost,
}: {
	session: TerminalSession;
	title: SessionTitle;
	group: SessionGroup;
	device: DeviceInfo;
	now: number;
	handlers: RowHandlers;
	/** What neod knows of the group's saved server. */
	server?: ServerState | undefined;
	/** The server lost tmux (`lostTmux`). */
	lost?: boolean | undefined;
}) {
	const win = useTerminalWindow();
	const toast = useToast();
	const windowNumber = win.windowOf(session.id);
	const elsewhere = win.ownerElsewhere(session.id);
	/** A session lives in one window: opening it here brings that one forward, and says so. */
	const sayWhere = () => {
		if (elsewhere)
			toast(`“${title.name}” is open in Window ${elsewhere.number}`);
	};
	const ended = session.state === "ended";
	const { offline, noAttach } = reachOf(session, group, server, lost);
	// the group says it for all its sessions; a row says it when others there answer. What neod knows of a server's sign-in
	// stands alone.
	const ownAnswer =
		(server && ownState(server)) || groupAnswer(group)
			? undefined
			: session.answering;
	// a title that is the program says it already; the machine stands where it was
	const detail = [title.subtitle ?? session.paneCommand, session.cwd]
		.filter(Boolean)
		.join(" · ");
	const run: Record<SessionEntryId, () => void> = {
		open: () => handlers.onOpen(session),
		"open-window": () => handlers.onOpenWindow?.(session),
		rename: () => handlers.onRename(session),
		detach: () => handlers.onDetach(session),
		kill: () => handlers.onKill(session),
		forget: () => handlers.onForget(session),
		remove: () => handlers.onRemove(session),
	};
	const menu = toMenuItems(
		sessionEntries({
			session,
			group,
			server,
			lost,
			device,
			place: "row",
			newWindow: handlers.onOpenWindow !== undefined,
		}),
		(id) => run[id](),
	);
	let actions: ReactNode;
	if (ended) {
		actions = (
			<>
				{offline ? null : (
					<NavLink
						href={win.href(startHereHref(session))}
						className="btn btn-sm"
						aria-label={`Start a new session here (${title.name})`}
					>
						Start a new session here
					</NavLink>
				)}
				<Button
					size="sm"
					icon="trash"
					aria-label={`Remove ${title.name}`}
					onClick={() => handlers.onRemove(session)}
				>
					Remove
				</Button>
			</>
		);
	} else if (offline) {
		actions = (
			<Button
				size="sm"
				variant="danger"
				icon="trash"
				aria-label={`Forget ${title.name}`}
				onClick={() => handlers.onForget(session)}
			>
				Forget…
			</Button>
		);
	} else {
		actions = (noAttach ? [] : rowActions(session, device)).map((action) => (
			<NavLink
				key={action.href}
				href={win.href(action.href)}
				className={action.primary ? "btn btn-sm btn-primary" : "btn btn-sm"}
				onClick={sayWhere}
			>
				{action.label}
			</NavLink>
		));
	}
	const row = (
		<li className={ended ? "trm-row is-ended" : "trm-row"}>
			<div className="trm-row-main">
				<span className="trm-row-n">
					<NavLink
						href={win.href(`/terminal/${session.id}`)}
						className="trm-row-name"
						onClick={sayWhere}
					>
						{title.name}
					</NavLink>
					{windowNumber === undefined ? null : (
						<Badge kind="outline">{`Window ${windowNumber}`}</Badge>
					)}
				</span>
				{session.kept ? <Badge kind="outline">in neod</Badge> : null}
				<span className="trm-row-detail mono" title={detail}>
					{detail || STATUS_LABEL[sessionStatus(session, device)]}
				</span>
			</div>
			<div className="trm-row-state">
				{ended ? (
					<Badge kind="stopped">{STATUS_LABEL.ended}</Badge>
				) : offline ? (
					// a machine that answers slowly is not said to be off
					group.away ? (
						<Badge kind="warn">Box away</Badge>
					) : session.answering ? null : (
						<Badge kind="warn">Machine off</Badge>
					)
				) : (
					<>
						{ownAnswer ? <AnswerBadge answer={ownAnswer} /> : null}
						<RoleBadges session={session} device={device} />
					</>
				)}
			</div>
			<time className="trm-row-when dim">
				{ago(session.lastActivityAt, now)}
			</time>
			<div className="trm-row-actions">
				{actions}
				<Kebab items={menu} label={`More actions for ${title.name}`} />
			</div>
		</li>
	);
	return <RightClickMenu items={menu}>{row}</RightClickMenu>;
}

/** The sessions of every machine, a group each: this host first, rows indented below the machine's header. */
export function SessionGroups({
	groups,
	device,
	now,
	handlers,
	servers,
}: {
	groups: SessionGroup[];
	device: DeviceInfo;
	now: number;
	handlers: RowHandlers;
	/** The saved servers, for the state and colour of their groups. */
	servers?: readonly SshServerView[] | undefined;
}) {
	const titleOf = useSessionTitles(groups.flatMap((group) => group.sessions));
	return (
		<div className="trm-groups">
			{groups.map((group) => {
				const headId = `trm-group-${group.id}`;
				const server = servers?.find((s) => s.id === group.id);
				const state = server
					? serverState(server, servers ?? [], now)
					: undefined;
				// a box that is away and left no address, and what neod knows of a saved server's sign-in, say more than "not
				// responding"
				const unreached = group.away && group.state !== "online";
				const answering =
					unreached || (state && ownState(state))
						? undefined
						: groupAnswer(group);
				const lost = server !== undefined && lostTmux(server);
				// why the sessions that were in that tmux have no Attach, unless the sign-in already says it
				const lostNote =
					lost &&
					!(state && ownState(state)) &&
					group.sessions.some((s) => s.state === "running" && !s.kept);
				const note = unreached
					? `${group.away} is away, so neod cannot reach this machine. Its sessions and its terminal access are kept; they are there again when the box is back. Forget removes the sessions from this list only.`
					: lostNote
						? `tmux was not found on ${group.label}. The sessions that were in it are kept, but cannot be opened until tmux is there again and the server has been tested.`
						: answering
							? answerText(answering, group.label)
							: state
								? state.text
								: group.state === "online"
									? null
									: OFFLINE_NOTE[group.state];
				// the saved servers' list is the fresher one: it is read again every 15 s
				const colour = server?.colour ?? group.colour;
				return (
					<section
						key={group.id}
						className="trm-grp"
						aria-labelledby={headId}
						{...colourMark(colour)}
					>
						<header className="trm-grp-h">
							{colour ? <i className="bx-dot" /> : null}
							<Icon name={GROUP_ICON[group.kind]} />
							<h2 id={headId}>{group.label}</h2>
							<Badge kind="outline">{GROUP_KIND[group.kind]}</Badge>
							{server ? (
								<span className="mono dim">
									{server.user}@{server.address}
								</span>
							) : null}
							{state && !answering ? (
								<Badge kind={DOT_BADGE[state.dot]}>{state.line}</Badge>
							) : group.away ? (
								<Badge kind="warn">{`${group.away} is away`}</Badge>
							) : answering ? (
								<AnswerBadge answer={answering} />
							) : group.state === "online" ? (
								<Badge kind="success">Online</Badge>
							) : (
								<Badge kind={STATE_BADGE[group.state].kind}>
									{STATE_BADGE[group.state].label}
								</Badge>
							)}
							<span className="dim">
								{group.sessions.length}{" "}
								{group.sessions.length === 1 ? "session" : "sessions"}
							</span>
							<span className="grow" />
							{group.ended ? (
								<Button
									size="sm"
									variant="ghost"
									icon="trash"
									aria-label={`Clear ended (${group.ended}) on ${group.label}`}
									onClick={() => handlers.onClearEnded(group)}
								>
									{`Clear ended (${group.ended})`}
								</Button>
							) : null}
						</header>
						{note ? <p className="trm-grp-note">{note}</p> : null}
						<ul
							className="trm-grp-list"
							aria-label={`Sessions on ${group.label}`}
						>
							{group.sessions.map((session) => (
								<Row
									key={session.id}
									session={session}
									title={titleOf(session)}
									group={group}
									device={device}
									now={now}
									handlers={handlers}
									server={state}
									lost={lost}
								/>
							))}
						</ul>
					</section>
				);
			})}
		</div>
	);
}
