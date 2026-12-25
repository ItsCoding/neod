/**
 * The Terminal's start screen (card 14, 3.5; on the phone the sessions root, 3.9): search, where to start, what runs, what
 * ended, and the quick starts. With `newSession` the options are open beside it (`/terminal/new`), on the phone as a sheet.
 */
import { isServerTarget, type TerminalSession } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import {
	type FormEvent,
	type KeyboardEvent,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { NavLink, useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Field, Input } from "@/components/ui/fields";
import { Kebab, type MenuItem } from "@/components/ui/menu";
import { PageHeader } from "@/components/ui/page-header";
import { useToast } from "@/components/ui/toast";
import { useAppHost } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { ContinueCard, continueCandidate } from "./ContinueCard";
import { currentDevice } from "./device";
import { groupSessions, isOffline, type SessionGroup } from "./groups";
import { NewSessionDialog } from "./NewSessionDialog";
import { nameError } from "./names";
import { PLACES } from "./places";
import { targetsKey, useSessionList, useTerminalSettings } from "./queries";
import { attachedTo, SessionGroups } from "./SessionGroups";
import {
	QuickStarts,
	RecentList,
	useStartSaid,
	WhereTiles,
} from "./StartParts";
import { useServers, useServersFeature } from "./servers/queries";
import { lostTmux, noConnection, serverState } from "./servers/server-state";
import { useSessionActions } from "./session-actions";
import { useSessionContext, useSessionTitles } from "./session-info";
import { sessionEntries, toMenuItems } from "./session-menu";
import {
	quickStartMatches,
	searchOf,
	sessionMatches,
	targetMatches,
} from "./start-search";
import { useTitleTabs } from "./TitleTabs";
import { useTabMoves } from "./tab-moves";
import { useNewSession } from "./useNewSession";
import { useTerminalWindow } from "./useTerminalWindow";
import { WelcomeTiles } from "./WelcomeTiles";
import "./sessions.css";
import "./start.css";

/** Keeps the "3 min ago" texts current without a server push. */
function useNow(intervalMs = 15_000) {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), intervalMs);
		return () => clearInterval(timer);
	}, [intervalMs]);
	return now;
}

const reason = (error: unknown) => errorText(error, "The request failed.");

export function SessionsPage({
	newSession = false,
	initialTarget,
	initialCwd,
	initialCommand,
}: {
	newSession?: boolean;
	initialTarget?: string;
	initialCwd?: string;
	initialCommand?: string;
}) {
	const go = useGo();
	const win = useTerminalWindow();
	const toast = useToast();
	const device = useMemo(() => currentDevice(), []);
	const sessions = useSessionList();
	const targets = useQuery({
		queryKey: targetsKey,
		queryFn: () => trpcClient.terminal.targets.list.query(),
	});
	const now = useNow();
	const serversOn = useServersFeature();
	const servers = useServers(
		serversOn || !!sessions.data?.some((s) => isServerTarget(s.target)),
	).data;
	const reached = servers?.filter(
		(s) => serverState(s, servers, now).condition === "reached",
	).length;
	const [renaming, setRenaming] = useState<TerminalSession>();
	const actions = useSessionActions(sessions.data);
	const titleOf = useSessionTitles(sessions.data);
	const contextOf = useSessionContext(sessions.data);
	const moves = useTabMoves(sessions.data);
	const starter = useNewSession();
	const said = useStartSaid();
	const { settings } = useTerminalSettings();
	const [typed, setTyped] = useState("");
	const query = searchOf(typed);

	const list = sessions.data ?? [];
	// A machine that cannot be asked cannot detach anything either.
	const groups = groupSessions(list, targets.data);
	const attached = groups.flatMap((group) =>
		isOffline(group) ? [] : group.sessions.filter(attachedTo),
	);
	const ended = list
		.filter((s) => s.state === "ended")
		.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
	// not one that a tab could not connect to: its row offers no Attach either
	const candidate = continueCandidate(
		list.filter((session) => {
			const server = servers?.find((s) => s.id === session.target);
			return (
				!server ||
				!noConnection(
					serverState(server, servers ?? [], now),
					lostTmux(server),
					session.kept,
				)
			);
		}),
		device,
	);
	const labelOf = (target: string) =>
		targets.data?.find((t) => t.id === target)?.label ??
		(target === "host" ? "This host" : target);
	const fail = (error: unknown) => toast(reason(error), { kind: "error" });

	const found = (s: TerminalSession) =>
		sessionMatches(query, s, titleOf(s).name, labelOf(s.target));
	const running = groupSessions(
		list.filter((s) => s.state === "running" && found(s)),
		targets.data,
	);
	const whereTargets = (targets.data ?? []).filter((t) =>
		targetMatches(query, t),
	);
	const recent = ended.filter(found);
	const quickShown = settings.templates.filter((q) =>
		quickStartMatches(query, q, labelOf(q.target)),
	);

	// An app of the native shell (a window, or the phone) declares the title, the actions and the open sessions through the
	// screen chrome; without a host (the classic layout) the page keeps its own header.
	const host = useAppHost();
	const hosted = host !== null;
	const phone = host?.kind === "phone";
	const tabs = useTitleTabs({
		sessions: sessions.data,
		device,
		show: host?.kind === "window",
	});
	// a shell that neod keeps is no tmux session
	const tmux = list.some((s) => s.kept) ? "" : "tmux ";
	const counts = `${list.length} ${tmux}session${list.length === 1 ? "" : "s"}${groups.length > 1 ? ` on ${groups.length} machines` : ""} · start on the PC, continue on the phone`;
	const line = tmux
		? "Sessions run in tmux on the host. Close the window and they keep going."
		: "Close the window and your sessions keep going.";

	/** Removes the ended sessions of one machine, or of all of them. */
	const clearEnded = (group?: SessionGroup) =>
		void trpcClient.terminal.sessions.clearEnded
			.mutate(group ? { target: group.id } : {})
			.then(
				({ removed }) =>
					toast(
						removed === 1
							? "1 ended session removed"
							: `${removed} ended sessions removed`,
						{ kind: "success" },
					),
				fail,
			);

	const clearAll = ended.length
		? {
				label: `Clear all ended (${ended.length})`,
				icon: "trash" as const,
				onSelect: () => clearEnded(),
			}
		: undefined;
	const detachAll = attached.length
		? {
				label: "Detach all",
				icon: "log-out" as const,
				onSelect: () => actions.detach(attached),
			}
		: undefined;
	useScreen(
		hosted
			? {
					// The window's title bar is the open sessions (the title is then only for assistive technology); the phone's
					// large title is "Terminal".
					title: "Terminal",
					subtitle: phone ? counts : undefined,
					titleBar: tabs.bar,
					actions: [
						...(phone && !starter.viewOnly
							? [
									{
										id: "new-session",
										label: "New session",
										icon: "plus" as const,
										href: win.href("/terminal/new"),
									},
								]
							: []),
						...(clearAll ? [{ id: "clear-ended", ...clearAll }] : []),
						...(detachAll ? [{ id: "detach-all", ...detachAll }] : []),
					],
				}
			: null,
	);

	// The search takes the keyboard when the screen opens, unless something else in front has it.
	const searchRef = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (phone || newSession) return;
		const field = searchRef.current;
		const active = document.activeElement;
		if (
			!field ||
			(active &&
				active !== document.body &&
				!field.closest(".wm-win")?.contains(active))
		)
			return;
		field.focus({ preventScroll: true });
	}, [phone, newSession]);

	/** What Enter in the search does: open the first running session found, or start on the first place found. */
	const firstHit = () => {
		if (!query) return undefined;
		const target = PLACES.flatMap((place) =>
			whereTargets.filter((t) => t.kind === place.kind),
		).find((t) => !starter.blockedOf(t.id));
		if (target)
			return {
				says: `Enter starts a session on ${target.label}`,
				run: () => said(starter.start(target.id)),
			};
		const session = running[0]?.sessions[0];
		if (session)
			return {
				says: `Enter opens ${titleOf(session).name}`,
				run: () => go(win.href(`/terminal/${session.id}`)),
			};
		const quick = quickShown.find((q) => !starter.blockedOf(q.target));
		return quick
			? {
					says: `Enter runs ${quick.name}`,
					run: () => said(starter.runQuickStart(quick)),
				}
			: undefined;
	};
	const hit = firstHit();
	const onSearchKey = (event: KeyboardEvent) => {
		if (event.key === "Escape" && typed) {
			event.preventDefault();
			setTyped("");
		}
		if (event.key !== "Enter") return;
		event.preventDefault();
		if (!event.repeat) hit?.run();
	};

	/** What an ended session's menu holds beside "Start again". */
	const endedMenu = (session: TerminalSession): MenuItem[] => {
		const context = contextOf(session);
		if (!context) return [];
		return toMenuItems(
			sessionEntries({
				...context,
				session,
				device,
				place: "row",
				newWindow: moves !== undefined,
			}),
			(id) => {
				if (id === "open") go(win.href(`/terminal/${session.id}`));
				else if (id === "open-window") moves?.openNew(session.id);
				else if (id === "rename") setRenaming(session);
				else if (id === "forget") actions.forget(session);
				else if (id === "remove") actions.remove(session);
			},
		);
	};
	const withEnded = groups.filter((group) => group.ended > 0);
	const recentHead = (
		<>
			{ended.length ? (
				<Button
					size="sm"
					variant="ghost"
					icon="trash"
					onClick={() => clearEnded()}
				>
					{`Clear all ended (${ended.length})`}
				</Button>
			) : null}
			{withEnded.length > 1 ? (
				<Kebab
					label="Clear the ended sessions of one machine"
					items={withEnded.map((group) => ({
						label: `Clear ended (${group.ended}) on ${group.label}`,
						onSelect: () => clearEnded(group),
					}))}
				/>
			) : null}
		</>
	);

	const lastPlace = starter.plus(undefined);
	const lastReason = starter.blockedOf(lastPlace.target);
	const nothing =
		!!query &&
		!hit &&
		running.length === 0 &&
		recent.length === 0 &&
		quickShown.length === 0 &&
		whereTargets.length === 0;

	const how = (
		<details className="trm-how-link" open={sessions.data?.length === 0}>
			<summary>How sessions work</summary>
			<ul>
				<li>
					Sessions run in <b>tmux</b> on the host. This browser only{" "}
					<i>attaches</i> to them.
				</li>
				<li>
					Closing a terminal asks whether to <b>kill</b> the session or leave it
					running. Losing signal only <b>detaches</b>.
				</li>
				<li>
					Reattaching <b>replays</b> what you missed. Sessions survive a neod
					restart because tmux holds them.
				</li>
				<li>
					One device controls a session at a time; others can <b>mirror</b> it
					read-only or <b>take over</b>.
				</li>
				<li>
					Killing is the only way to end a session. An ended one stays in the
					list until you remove it.
				</li>
			</ul>
		</details>
	);

	return (
		<div
			className={
				newSession && host?.kind === "window"
					? "trm-start has-panel"
					: "trm-start"
			}
		>
			<section className="trm-mgr" aria-label="Sessions">
				{hosted ? (
					phone ? null : (
						<PageHeader title="Terminal" subtitle={line} />
					)
				) : (
					<PageHeader
						title="Terminal"
						subtitle={line}
						crumbs={[
							{ label: "Terminal", href: "/terminal" },
							{ label: "Start" },
						]}
						primary={
							<NavLink
								href={win.href("/terminal/new")}
								className="btn btn-primary"
							>
								<Icon name="plus" size="sm" />
								<span>New session</span>
							</NavLink>
						}
						actions={[
							...(serversOn
								? [
										{
											label: "Servers",
											icon: "server" as const,
											onSelect: () => go(win.href("/terminal/servers")),
										},
									]
								: []),
							...(detachAll ? [detachAll] : []),
						]}
					/>
				)}
				{starter.viewOnly ? (
					<Banner kind="info" title="Look only">
						{starter.noNetworkReason}
					</Banner>
				) : null}
				{phone ? (
					starter.viewOnly ? null : (
						<div className="trm-root-new">
							<Button
								variant="primary"
								icon="plus"
								aria-disabled={lastReason ? true : undefined}
								onClick={(event) => {
									if (event.detail <= 1) said(starter.start(lastPlace.target));
								}}
							>
								{lastPlace.target === "host"
									? "New session on this host"
									: `New session on ${lastPlace.label}`}
							</Button>
							{lastReason ? <p className="dim">{lastReason}</p> : null}
							<NavLink
								href={win.href("/terminal/new")}
								className="btn btn-ghost"
							>
								Choose where…
							</NavLink>
						</div>
					)
				) : (
					<div className="trm-search">
						<Input
							ref={searchRef}
							type="search"
							icon="search"
							aria-label="Search sessions, machines and commands"
							placeholder="Search sessions, machines and commands…"
							value={typed}
							onChange={(event) => setTyped(event.target.value)}
							onKeyDown={onSearchKey}
						/>
						{hit ? <p className="trm-search-hit">{hit.says}</p> : null}
						{nothing ? (
							<p className="trm-search-hit">
								Nothing matches “{typed.trim()}”.
							</p>
						) : null}
					</div>
				)}
				{how}
				{targets.isError ? (
					<Banner kind="error" title="Targets could not be loaded">
						Reload the page to try again.
					</Banner>
				) : null}
				{phone || starter.viewOnly ? null : (
					<WhereTiles
						starter={starter}
						targets={whereTargets}
						showContainers={
							!!query && whereTargets.some((t) => t.kind === "container")
						}
					/>
				)}

				{serversOn && hosted && servers ? (
					<NavLink href={win.href("/terminal/servers")} className="trm-srv-row">
						<Icon name="server" size="sm" />
						<b>Servers</b>
						<span className="dim">
							{servers.length} saved · {reached} reached
						</span>
						<Icon name="chevron-right" size="sm" />
					</NavLink>
				) : null}
				{sessions.isPending ? <Skeleton lines={4} /> : null}
				{sessions.isError ? (
					<Banner kind="error" title="Sessions could not be loaded">
						Reload the page to try again.
					</Banner>
				) : null}
				{sessions.data ? (
					<>
						{candidate && found(candidate) ? (
							<ContinueCard
								session={candidate}
								title={titleOf(candidate).full}
								now={now}
								targetLabel={labelOf(candidate.target)}
							/>
						) : null}
						{!phone && list.length > 0 && !query ? (
							<p className="trm-counts">{counts}</p>
						) : null}
						{running.length ? (
							<section className="trm-sec" aria-label="Running">
								<h2>Running</h2>
								<SessionGroups
									groups={running}
									device={device}
									now={now}
									servers={servers}
									handlers={{
										onRename: setRenaming,
										onOpen: (s) => go(win.href(`/terminal/${s.id}`)),
										...(moves
											? {
													onOpenWindow: (s: TerminalSession) =>
														moves.openNew(s.id),
												}
											: {}),
										onDetach: (s) => actions.detach([s]),
										onKill: actions.kill,
										onForget: actions.forget,
										onRemove: actions.remove,
										onClearEnded: clearEnded,
									}}
								/>
							</section>
						) : query ? null : list.length === 0 ? (
							<Empty
								icon="terminal"
								title="No sessions yet"
								text="Start one on the host or on a machine. It keeps running when you close the tab."
							/>
						) : (
							<p className="dim">Nothing is running.</p>
						)}
						<RecentList
							rows={recent.map((session) => ({
								session,
								name: titleOf(session).name,
								machine: labelOf(session.target),
								inContainer:
									targets.data?.find((t) => t.id === session.target)?.kind ===
									"container",
								reason: starter.blockedOf(session.target),
							}))}
							starter={starter}
							now={now}
							menuOf={endedMenu}
							onRemove={actions.remove}
							head={recentHead}
						/>
					</>
				) : null}
				{starter.viewOnly ? null : (
					<QuickStarts starter={starter} shown={quickShown} />
				)}
				{hosted ? <WelcomeTiles groups={groups} device={device} /> : null}
			</section>

			<NewSessionDialog
				open={newSession}
				// beside the screen in a window; the phone's sheet and the classic view's dialog otherwise
				panel={host?.kind === "window"}
				initialTarget={initialTarget}
				initialCwd={initialCwd}
				initialCommand={initialCommand}
				sessionHref={(id) => win.href(`/terminal/${id}`)}
				addServerHref={win.href("/terminal/servers?add=true")}
				onOpenChange={(open) => {
					if (!open) go(win.href("/terminal/sessions"));
				}}
				quickStarts={
					phone && settings.templates.length > 0 ? (
						<fieldset className="trm-nd-l">
							<legend>Quick starts</legend>
							<div className="trm-tgs">
								{settings.templates.map((quick) => {
									const off = starter.blockedOf(quick.target);
									return (
										<button
											key={quick.id}
											type="button"
											className="trm-tg trm-qs-row"
											disabled={!!off}
											onClick={(event) => {
												if (event.detail <= 1)
													said(starter.runQuickStart(quick));
											}}
										>
											<Icon name="zap" />
											<span className="trm-tg-t">
												<b>{quick.name}</b>
												<small>{off ?? labelOf(quick.target)}</small>
											</span>
										</button>
									);
								})}
							</div>
						</fieldset>
					) : null
				}
			/>
			{/* the tabs ask their own questions; these are the ones of a screen without tabs */}
			{starter.dialog}
			{tabs.dialog}
			{renaming ? (
				<RenameDialog
					key={renaming.id}
					session={renaming}
					title={titleOf(renaming).name}
					onClose={() => setRenaming(undefined)}
				/>
			) : null}
			{actions.dialog}
		</div>
	);
}

function RenameDialog({
	session,
	title,
	onClose,
}: {
	session: TerminalSession;
	/** What it is called now; only another text is stored as the owner's name. */
	title: string;
	onClose: () => void;
}) {
	const toast = useToast();
	// as it was when the dialog opened: what runs there may change the title meanwhile
	const [before] = useState(title);
	const [name, setName] = useState(before);
	const [error, setError] = useState<string>();

	const submit = (event: FormEvent) => {
		event.preventDefault();
		const next = name.trim();
		if (next === before) {
			onClose();
			return;
		}
		const problem = nameError(next);
		if (problem) {
			setError(problem);
			return;
		}
		onClose();
		trpcClient.terminal.sessions.rename
			.mutate({ id: session.id, name: next })
			.then(() => toast(`Renamed to “${next}”`, { kind: "success" }))
			.catch((failure: unknown) => toast(reason(failure), { kind: "error" }));
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Rename session"
			subtitle="Changes the name shown in tabs and in the list."
			icon="settings"
			size="sm"
			footer={
				<>
					<Button variant="ghost" onClick={onClose}>
						Cancel
					</Button>
					<Button variant="primary" type="submit" form="rename-session-form">
						Rename
					</Button>
				</>
			}
		>
			<form id="rename-session-form" onSubmit={submit} noValidate>
				<Field label="Session name" htmlFor="trm-rename" error={error}>
					<Input
						id="trm-rename"
						value={name}
						invalid={!!error}
						onChange={(event) => {
							setName(event.target.value);
							setError(undefined);
						}}
					/>
				</Field>
			</form>
		</Dialog>
	);
}
