import {
	defaultSessionName,
	isServerTarget,
	type TerminalSession,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink, useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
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
import { attachedTo, attachmentsOf, SessionGroups } from "./SessionGroups";
import { useServers, useServersFeature } from "./servers/queries";
import { lostTmux, noConnection, serverState } from "./servers/server-state";
import { useTitleTabs } from "./TitleTabs";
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
	const [killing, setKilling] = useState<TerminalSession>();
	const [forgetting, setForgetting] = useState<TerminalSession>();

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

	const detach = (targetSessions: TerminalSession[]) => {
		const calls = targetSessions.flatMap((s) =>
			attachmentsOf(s).map((a) =>
				trpcClient.terminal.sessions.detach.mutate({
					id: s.id,
					deviceId: a.device.id,
				}),
			),
		);
		void Promise.all(calls).then(
			() =>
				toast(
					targetSessions.length === 1
						? "Detached"
						: `${targetSessions.length} sessions detached`,
					{ kind: "success", sub: "They keep running on the host" },
				),
			(error: unknown) => toast(reason(error), { kind: "error" }),
		);
	};

	// A refusal reaches the confirm dialog, which stays open and shows it.
	const kill = async () => {
		const session = killing;
		if (!session) return;
		await trpcClient.terminal.sessions.kill.mutate({ id: session.id });
		toast("Session killed", { kind: "success" });
	};

	const forget = async () => {
		if (!forgetting) return;
		const session = forgetting;
		const after = forgetWords(session, list, labelOf(session.target)).after;
		await trpcClient.terminal.sessions.remove.mutate({
			id: session.id,
			forget: session.state === "running",
		});
		toast(`Forgot “${session.name}”`, { kind: "success", sub: after });
	};

	const remove = (session: TerminalSession) =>
		void trpcClient.terminal.sessions.remove
			.mutate({ id: session.id })
			.then(
				() => toast(`Removed “${session.name}”`, { kind: "success" }),
				fail,
			);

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
				onSelect: () => detach(attached),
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
								onDetach: (s) => detach([s]),
								onKill: setKilling,
								onForget: setForgetting,
								onRemove: remove,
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
					onClose={() => setRenaming(undefined)}
				/>
			) : null}
			<ConfirmDialog
				open={killing !== undefined}
				onOpenChange={(open) => {
					if (!open) setKilling(undefined);
				}}
				title={`Kill “${killing?.name ?? ""}”?`}
				message={`This ends ${killing?.kept ? "the shell neod keeps for this session" : `tmux session neo-${killing?.id ?? ""}`} and everything running in it. Detaching keeps it running; killing cannot be undone.`}
				confirmLabel="Kill session"
				danger
				onConfirm={kill}
			/>
			<ConfirmDialog
				open={forgetting !== undefined}
				onOpenChange={(open) => {
					if (!open) setForgetting(undefined);
				}}
				title={`Forget “${forgetting?.name ?? ""}”?`}
				message={
					forgetting
						? forgetWords(forgetting, list, labelOf(forgetting.target)).ask
						: ""
				}
				confirmLabel="Forget session"
				danger
				onConfirm={forget}
			/>
		</section>
	);
}

/**
 * What Forget… says before (`ask`) and after. A machine that comes back is listed again by itself. A saved server is asked only
 * while a session on it runs in the list, so after the last one there is forgotten nothing brings it back.
 */
function forgetWords(
	session: TerminalSession,
	sessions: readonly TerminalSession[],
	name: string,
): { ask: string; after: string } {
	const unnamed = defaultSessionName(session.id);
	if (!isServerTarget(session.target))
		return {
			ask: `neod cannot reach ${name} now, so the session cannot be ended from here. It may still be running there. Forget only removes it from this list; nothing on the machine is stopped. If the machine comes back and the session still runs, it reappears in this list as “${unnamed}”, without the name it has now.`,
			after: `If it still runs when ${name} is back, it reappears as “${unnamed}”`,
		};
	const cannot = `neod cannot ask ${name} about this session now. It may still be running there. Forget only removes it from this list; nothing on the server is stopped.`;
	const askedAgain = sessions.some(
		(other) =>
			other.id !== session.id &&
			other.target === session.target &&
			other.state === "running",
	);
	return askedAgain
		? {
				ask: `${cannot} If neod finds it still running there, it reappears in this list as “${unnamed}”, without the name it has now.`,
				after: `If neod finds it still running on ${name}, it reappears as “${unnamed}”`,
			}
		: {
				ask: `${cannot} It does not come back by itself: neod asks a saved server only while a session on it runs in this list.`,
				after: `neod asks ${name} only while a session there runs in this list, so it does not come back by itself`,
			};
}

function RenameDialog({
	session,
	onClose,
}: {
	session: TerminalSession;
	onClose: () => void;
}) {
	const toast = useToast();
	const [name, setName] = useState(session.name);
	const [error, setError] = useState<string>();

	const submit = (event: FormEvent) => {
		event.preventDefault();
		const next = name.trim();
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
