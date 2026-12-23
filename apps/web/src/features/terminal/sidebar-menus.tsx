// The menus of the Terminal's sidebar: a session's row, and the row or heading of a machine or saved server.
import {
	isServerTarget,
	type SshServerView,
	type TerminalSession,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import {
	cloneElement,
	type ReactElement,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { RightClickMenu } from "@/components/ui/context-menu";
import type { MenuItem } from "@/components/ui/menu";
import { filesAddress, filesRemoteHref } from "@/features/files/href";
import { trpcClient } from "@/lib/trpc";
import { currentDevice } from "./device";
import { FILES_LATER, filesAccess } from "./files-access";
import { targetsKey, useSessionList } from "./queries";
import { serverEntries, useTestServer } from "./servers/actions";
import { useServers } from "./servers/queries";
import { RemoveServerDialog } from "./servers/RemoveServerDialog";
import { useRenameSession, useSessionActions } from "./session-actions";
import { useSessionContext, useSessionTitles } from "./session-info";
import {
	type SessionEntryId,
	sessionEntries,
	toMenuItems,
} from "./session-menu";
import type { SidebarMenus } from "./sidebar";
import { RenameField } from "./TabStrip";
import { useTabMoves } from "./tab-moves";
import { useTerminalWindow } from "./useTerminalWindow";

/** A session's row: the entries of its ⋮ menu; Rename… turns the row into a field, as a tab does. */
function SessionRowMenu({
	session,
	children,
}: {
	session: TerminalSession;
	children: ReactElement<{ className?: string }>;
}) {
	const sessions = useSessionList().data;
	const titleOf = useSessionTitles(sessions);
	const contextOf = useSessionContext(sessions);
	const actions = useSessionActions(sessions);
	const rename = useRenameSession();
	const moves = useTabMoves(sessions);
	const win = useTerminalWindow();
	const go = useGo();
	const device = useMemo(() => currentDevice(), []);
	const [renaming, setRenaming] = useState(false);
	// after Enter or Escape the row has the keyboard again
	const row = useRef<HTMLElement>(null);
	const refocus = useRef(false);
	useEffect(() => {
		if (renaming || !refocus.current) return;
		refocus.current = false;
		row.current?.focus();
	}, [renaming]);

	const run: Record<SessionEntryId, () => void> = {
		open: () => go(win.href(`/terminal/${session.id}`)),
		"open-window": () => moves?.openNew(session.id),
		rename: () => setRenaming(true),
		detach: () => actions.detach([session]),
		kill: () => actions.kill(session),
		forget: () => actions.forget(session),
		remove: () => actions.remove(session),
	};
	const context = contextOf(session);
	const items = context
		? toMenuItems(
				sessionEntries({
					...context,
					session,
					device,
					place: "row",
					newWindow: moves !== undefined,
				}),
				(id) => run[id](),
			)
		: [];

	if (renaming)
		return (
			<div className={children.props.className}>
				<span className="nv-l">
					<Icon name="terminal" />
				</span>
				<RenameField
					name={titleOf(session).name}
					onDone={(next, keyboard) => {
						refocus.current = keyboard;
						setRenaming(false);
						if (next !== undefined) rename(session.id, next);
					}}
				/>
			</div>
		);
	return (
		<>
			<RightClickMenu items={items}>
				{cloneElement(children, { ref: row } as object)}
			</RightClickMenu>
			{actions.dialog}
		</>
	);
}

/** A machine's heading or a saved server's row: New session here, Files, and a saved server's own entries. */
function PlaceMenu({
	target,
	children,
}: {
	target: string;
	children: ReactElement;
}) {
	const targets = useQuery({
		queryKey: targetsKey,
		queryFn: () => trpcClient.terminal.targets.list.query(),
	});
	const servers = useServers(isServerTarget(target)).data;
	const server = servers?.find((s) => s.id === target);
	const test = useTestServer();
	const win = useTerminalWindow();
	const go = useGo();
	const [removing, setRemoving] = useState<SshServerView>();
	const files = filesAccess(target, targets);
	// a machine that is off, or gone from the list, cannot be started on
	const startable =
		targets.data === undefined ||
		targets.data.some((t) => t.id === target && t.state !== "stopped");

	const items: MenuItem[] = [
		{
			label: "New session here",
			icon: "plus",
			href: win.href(`/terminal/new?target=${encodeURIComponent(target)}`),
			disabled: !startable,
		},
		// servers get their files with the next update: said, not hidden, as their pages do
		...(files.available || files.text === FILES_LATER
			? [
					{
						label: "Files",
						icon: "folder",
						disabled: !files.available,
						href:
							target === "host"
								? filesAddress({})
								: filesRemoteHref(target, undefined),
					} satisfies MenuItem,
				]
			: []),
		...(server
			? [
					{ divider: true } as const,
					...serverEntries({
						test: () => void test(server),
						details: () =>
							go(win.href(`/terminal/servers?server=${server.id}`)),
						remove: () => setRemoving(server),
					}),
				]
			: []),
	];
	return (
		<>
			<RightClickMenu items={items}>{children}</RightClickMenu>
			{removing && servers ? (
				<RemoveServerDialog
					server={removing}
					servers={servers}
					onClose={() => setRemoving(undefined)}
					onRemoved={() => setRemoving(undefined)}
				/>
			) : null}
		</>
	);
}

export const sidebarMenus: SidebarMenus = {
	session: (session) => (row) => (
		<SessionRowMenu session={session}>
			{row as ReactElement<{ className?: string }>}
		</SessionRowMenu>
	),
	place: (target) => (row) => <PlaceMenu target={target}>{row}</PlaceMenu>,
};
