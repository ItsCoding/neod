import type { DeviceInfo, SshServerView, TerminalSession } from "@neo/shared";
import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Kebab, type MenuItem } from "@/components/ui/menu";
import { ago } from "@/lib/ago";
import { AnswerBadge } from "./AnswerTag";
import { answerText } from "./answer-words";
import {
	type GroupState,
	groupAnswer,
	isOffline,
	type SessionGroup,
} from "./groups";
import {
	lostTmux,
	noConnection,
	ownState,
	type ServerState,
	serverState,
} from "./servers/server-state";
import { STATUS_LABEL, sessionStatus } from "./status";
import { dotKind, StateDot } from "./TabStrip";
import { useTerminalWindow } from "./useTerminalWindow";
import "@/components/box-chip.css";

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
			<StateDot kind={kind} />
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
	onRename: (session: TerminalSession) => void;
	onDetach: (session: TerminalSession) => void;
	onKill: (session: TerminalSession) => void;
	onForget: (session: TerminalSession) => void;
	onRemove: (session: TerminalSession) => void;
	onClearEnded: (group: SessionGroup) => void;
};

function Row({
	session,
	group,
	device,
	now,
	handlers,
	server,
	lost,
}: {
	session: TerminalSession;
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
	const ended = session.state === "ended";
	// Only not answering: the session is kept, so it is opened as usual, and Forget…, which drops its name, waits in the menu.
	// A machine of a box that is away is online here while neod still has its address: a try is worth it, and it is like any other.
	const silent =
		session.answering?.state === "silent" &&
		(group.state === "online" ||
			(group.state === "unreachable" && !group.away));
	const offline = isOffline(group) && !silent;
	// a server that did not answer keeps every action, and its sessions can also be dropped from the list
	const unreached = group.kind === "server" && group.state !== "online";
	// neod signs in there only after the owner acts, and a tab opens no connection until then (`gate.ts`). A shell that neod
	// holds is still killed: that takes no connection.
	const noSignIn = server?.blocked === true && !session.kept;
	// no tab gets a connection there, or the session was in a tmux that is gone
	const noAttach =
		server !== undefined && noConnection(server, lost === true, session.kept);
	// the group says it for all its sessions; a row says it when others there answer. What neod knows of a server's sign-in
	// stands alone.
	const ownAnswer =
		(server && ownState(server)) || groupAnswer(group)
			? undefined
			: session.answering;
	const detail = [session.paneCommand, session.cwd].filter(Boolean).join(" · ");
	const menu: MenuItem[] = [
		{ label: "Rename…", onSelect: () => handlers.onRename(session) },
		...(!ended && !offline && attachedTo(session)
			? [{ label: "Detach", onSelect: () => handlers.onDetach(session) }]
			: []),
		// A machine that is only stopped is not asked; one that does not answer or is not listed may still take a kill
		// (the server says if it cannot), so a session there is never stuck without a way out.
		...(!ended && !noSignIn && (!offline || group.state !== "stopped")
			? [
					{ divider: true } as const,
					{
						label:
							isOffline(group) || group.away
								? "Try to kill session…"
								: "Kill session…",
						danger: true,
						onSelect: () => handlers.onKill(session),
					},
				]
			: []),
		// never for a shell that neod holds: the server refuses it (the shell runs), and Kill always ends such a shell
		...(!session.kept && (silent || (!ended && (unreached || noAttach)))
			? [
					{
						label: "Forget…",
						danger: true,
						onSelect: () => handlers.onForget(session),
					},
				]
			: []),
	];
	let actions: ReactNode;
	if (ended) {
		actions = (
			<>
				{offline ? null : (
					<NavLink
						href={win.href(startHereHref(session))}
						className="btn btn-sm"
						aria-label={`Start a new session here (${session.name})`}
					>
						Start a new session here
					</NavLink>
				)}
				<Button
					size="sm"
					icon="trash"
					aria-label={`Remove ${session.name}`}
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
				aria-label={`Forget ${session.name}`}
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
			>
				{action.label}
			</NavLink>
		));
	}
	return (
		<li className={ended ? "trm-row is-ended" : "trm-row"}>
			<div className="trm-row-main">
				<NavLink
					href={win.href(`/terminal/${session.id}`)}
					className="trm-row-name"
				>
					{session.name}
				</NavLink>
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
				<Kebab items={menu} label={`More actions for ${session.name}`} />
			</div>
		</li>
	);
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
				return (
					<section
						key={group.id}
						className="trm-grp"
						aria-labelledby={headId}
						data-c={server?.colour}
					>
						<header className="trm-grp-h">
							<Icon name={GROUP_ICON[group.kind]} />
							{server ? <i className="bx-dot" /> : null}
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
