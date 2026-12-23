import { isServerTarget, type TerminalSession } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink, useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Field, Input } from "@/components/ui/fields";
import { PageHeader } from "@/components/ui/page-header";
import { useToast } from "@/components/ui/toast";
import { useAppHost } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { ContinueCard, continueCandidate } from "./ContinueCard";
import { currentDevice } from "./device";
import { groupSessions, isOffline, type SessionGroup } from "./groups";
import { NewSessionDialog, targetsKey } from "./NewSessionDialog";
import { nameError } from "./names";
import { useSessionList } from "./queries";
import { attachedTo, SessionGroups } from "./SessionGroups";
import { useServers, useServersFeature } from "./servers/queries";
import { lostTmux, noConnection, serverState } from "./servers/server-state";
import { useSessionActions } from "./session-actions";
import { useSessionTitles } from "./session-info";
import { useTitleTabs } from "./TitleTabs";
import { useTabMoves } from "./tab-moves";
import { useTerminalWindow } from "./useTerminalWindow";
import { WelcomeTiles } from "./WelcomeTiles";
import "./sessions.css";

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

/** The sessions manager (`/terminal/sessions`). With `newSession` the new-session dialog is open (`/terminal/new`). */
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
	const moves = useTabMoves(sessions.data);

	const list = sessions.data ?? [];
	// A machine that cannot be asked cannot detach anything either.
	const groups = groupSessions(list, targets.data);
	const attached = groups.flatMap((group) =>
		isOffline(group) ? [] : group.sessions.filter(attachedTo),
	);
	const endedCount = list.filter((s) => s.state === "ended").length;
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
		targets.data?.find((t) => t.id === target)?.label ?? target;
	const fail = (error: unknown) => toast(reason(error), { kind: "error" });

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
	const subtitle = `${list.length} ${tmux}session${list.length === 1 ? "" : "s"}${groups.length > 1 ? ` on ${groups.length} machines` : ""} · start on the PC, continue on the phone`;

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

	const clearAll = endedCount
		? {
				label: `Clear all ended (${endedCount})`,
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
					// large title is "Sessions" with its subtitle.
					title: phone ? "Sessions" : "Terminal",
					subtitle: phone ? subtitle : undefined,
					titleBar: tabs.bar,
					actions: [
						...(phone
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

	return (
		<section className="trm-mgr" aria-label="Sessions">
			{hosted ? (
				phone ? null : (
					<PageHeader title="Sessions" subtitle={subtitle} />
				)
			) : (
				<PageHeader
					title="Sessions"
					subtitle={subtitle}
					crumbs={[
						{ label: "Terminal", href: "/terminal" },
						{ label: "Sessions" },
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
						...(clearAll ? [clearAll] : []),
						...(detachAll ? [detachAll] : []),
					]}
				/>
			)}
			{hosted ? <WelcomeTiles groups={groups} device={device} /> : null}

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
					{candidate ? (
						<ContinueCard
							session={candidate}
							title={titleOf(candidate).full}
							now={now}
							targetLabel={labelOf(candidate.target)}
						/>
					) : null}
					{groups.length ? (
						<SessionGroups
							groups={groups}
							device={device}
							now={now}
							servers={servers}
							handlers={{
								onRename: setRenaming,
								onOpen: (s) => go(win.href(`/terminal/${s.id}`)),
								...(moves
									? {
											onOpenWindow: (s: TerminalSession) => moves.openNew(s.id),
										}
									: {}),
								onDetach: (s) => actions.detach([s]),
								onKill: actions.kill,
								onForget: actions.forget,
								onRemove: actions.remove,
								onClearEnded: clearEnded,
							}}
						/>
					) : (
						<Empty
							icon="terminal"
							title="No sessions yet"
							text="Start one on the host or on a machine. It keeps running when you close the tab."
							actions={
								<NavLink
									href={win.href("/terminal/new")}
									className="btn btn-primary"
								>
									<Icon name="plus" size="sm" />
									<span>New session</span>
								</NavLink>
							}
						/>
					)}
					<aside className="trm-how">
						<div className="trm-how-h">
							<Icon name="info" size="sm" />
							<b>How sessions work</b>
						</div>
						<ul>
							<li>
								<span>
									Sessions run in <b>tmux</b> on the host. This browser only{" "}
									<i>attaches</i> to them.
								</span>
							</li>
							<li>
								<span>
									Closing a terminal asks whether to <b>kill</b> the session or
									leave it running. Losing signal only <b>detaches</b>.
								</span>
							</li>
							<li>
								<span>
									Reattaching <b>replays</b> what you missed. Sessions survive a
									neod restart because tmux holds them.
								</span>
							</li>
							<li>
								<span>
									One device controls a session at a time; others can{" "}
									<b>mirror</b> it read-only or <b>take over</b>.
								</span>
							</li>
						</ul>
						<div className="trm-how-f">
							Killing is the only way to end a session. An ended one stays in
							the list until you remove it.
						</div>
					</aside>
				</>
			) : null}

			<NewSessionDialog
				open={newSession}
				initialTarget={initialTarget}
				initialCwd={initialCwd}
				initialCommand={initialCommand}
				sessionHref={(id) => win.href(`/terminal/${id}`)}
				addServerHref={win.href("/terminal/servers?add=true")}
				onOpenChange={(open) => {
					if (!open) go(win.href("/terminal/sessions"));
				}}
			/>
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
		</section>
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
