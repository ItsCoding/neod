import { SessionId, type TerminalRole } from "@neo/shared";
import { Navigate } from "@tanstack/react-router";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Empty, Skeleton } from "@/components/ui/empty";
import { useSessionList } from "./queries";
import { useOpenTabs, useTerminalWindow } from "./useTerminalWindow";
import { Workspace } from "./Workspace";
import "./terminal.css";

/** `/terminal` opens the session used last (else the first running one); `/terminal/$id` opens that session. */
export function TerminalPage({
	sessionId,
	mode,
	takeover,
	history,
	view,
}: {
	sessionId?: string;
	mode?: TerminalRole;
	takeover?: boolean;
	history?: boolean;
	view?: "chat";
}) {
	if (sessionId === undefined) return <Landing />;
	if (!SessionId.safeParse(sessionId).success) {
		return <NotFound id={sessionId} />;
	}
	return (
		<Workspace
			key={sessionId}
			sessionId={sessionId}
			mode={mode}
			takeover={takeover}
			history={history}
			view={view}
		/>
	);
}

function Landing() {
	const sessions = useSessionList();
	const win = useTerminalWindow();
	const { tabs } = useOpenTabs(undefined);
	if (sessions.isPending) return <Skeleton lines={4} />;
	const running = sessions.data?.filter((s) => s.state === "running") ?? [];
	// A session another open window holds is not taken from it by opening this one.
	const list = running.filter((s) => !win.ownerElsewhere(s.id));
	const last = tabs.findLast((id) => list.some((s) => s.id === id));
	const target = last ?? list[0]?.id;
	// Everything that runs is open elsewhere: the list of sessions says where.
	const to = target
		? `/terminal/${target}`
		: running.length > 0
			? "/terminal/sessions"
			: undefined;
	if (to)
		return (
			<Navigate to={to} search={{ instance: win.instance } as never} replace />
		);
	return (
		<div className="trm-nf">
			<Empty
				icon="terminal"
				title="No sessions yet"
				text="Start a session on the host. It keeps running when you close this tab, and you can continue it from your phone."
				actions={
					<>
						<NavLink href={win.href("/terminal/sessions")} className="btn">
							<Icon name="list" size="sm" />
							<span>All sessions</span>
						</NavLink>
						<NavLink
							href={win.href("/terminal/new")}
							className="btn btn-primary"
						>
							<Icon name="plus" size="sm" />
							<span>New session</span>
						</NavLink>
					</>
				}
			/>
		</div>
	);
}

function NotFound({ id }: { id: string }) {
	const win = useTerminalWindow();
	return (
		<div className="trm-nf">
			<Empty
				icon="terminal"
				title="Session not found"
				text={`There is no session ${id}. It may have been killed.`}
				actions={
					<NavLink href={win.href("/terminal/sessions")} className="btn">
						<Icon name="list" size="sm" />
						<span>All sessions</span>
					</NavLink>
				}
			/>
		</div>
	);
}
