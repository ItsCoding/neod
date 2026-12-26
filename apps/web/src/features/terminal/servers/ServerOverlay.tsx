import type { TerminalSession } from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink, useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { trpcClient } from "@/lib/trpc";
import { rememberTarget } from "../new-session";
import { Banner, Card } from "../OverlayCard";
import type { SocketState } from "../useTerminalSocket";
import { useTerminalWindow } from "../useTerminalWindow";
import type { ServerState } from "./server-state";

/** What a session's screen knows of the saved server it is on. */
export interface ServerOfSession {
	name: string;
	/** The server's id: the session's target. */
	target: string;
	/** neod keeps the shell itself: it ends when the connection drops. */
	kept: boolean;
	noTmux: boolean;
	/** The server lost tmux (`lostTmux`): with `kept` false, this session cannot be opened. */
	lost: boolean;
	state: ServerState;
}

/**
 * The session on screen was in a tmux that is gone: that says more than how the last try went. What neod knows of the
 * sign-in, and a server that is not reached, come first.
 */
const inLostTmux = ({ lost, kept, state }: ServerOfSession) =>
	lost && !kept && !state.blocked && state.condition !== "unreachable";

/** A terminal that works, ended or was left on purpose says its own words. */
const OWN_WORDS: readonly SocketState[] = [
	"live",
	"ended",
	"missing",
	"detached",
	"replaced",
	"expired",
];
const BROKEN: readonly ServerState["condition"][] = [
	"unreachable",
	"failed",
	"key-refused",
	"key-missing",
];

/** Whether the server's card stands over the terminal. */
export const serverCardFor = (
	server: ServerOfSession,
	socket: SocketState,
): boolean =>
	!OWN_WORDS.includes(socket) &&
	(server.state.blocked ||
		((inLostTmux(server) || BROKEN.includes(server.state.condition)) &&
			(socket === "reconnecting" || socket === "unreachable")));

/**
 * Whether neod knows why the server cannot be used, beyond that it does not answer: its own card then stays in front of the
 * one for a computer that may be asleep.
 */
export const knowsWhy = (server: ServerOfSession): boolean =>
	server.state.blocked ||
	inLostTmux(server) ||
	server.state.condition === "key-refused" ||
	server.state.condition === "key-missing";

/**
 * A tab on a server that cannot be used (design section 4): the server's reason and the way to its settings. While neod
 * starts nothing there, no "Try again": the tab connects by itself once the server is in order.
 */
export function ServerCard({
	server,
	onRetry,
	close,
}: {
	server: ServerOfSession;
	onRetry: () => void;
	/** The "Close session" button, for a session that runs. */
	close?: React.ReactNode;
}) {
	const win = useTerminalWindow();
	const { state } = server;
	const lost = inLostTmux(server);
	return (
		<Card
			icon="alert-circle"
			tone={lost || state.dot === "warn" ? "warn" : "bad"}
			title={lost ? `tmux was not found on ${server.name}` : state.line}
			actions={
				<>
					<NavLink
						href={win.href(`/terminal/servers?server=${state.subject}`)}
						className="btn btn-sm"
					>
						Open server settings
					</NavLink>
					{close}
					{state.blocked ? null : (
						<Button variant="primary" onClick={onRetry}>
							Try again
						</Button>
					)}
				</>
			}
		>
			{lost
				? "This session was in tmux there. It is kept, but cannot be opened until tmux is there again and the server has been tested."
				: (state.text ?? `${server.name} cannot be used right now.`)}
		</Card>
	);
}

/** A session neod kept itself has ended: why, and a new one on the same server. */
export function ServerEnded({
	server,
	name,
	again,
	restarted,
	exitCode,
	actions,
}: {
	server: ServerOfSession;
	/** The session's title, as the screen says it. */
	name: string;
	/** The ended session's own name and who gave it, for the new one (`TerminalSession.named`). */
	again: Pick<TerminalSession, "name" | "named">;
	/** The connection closed because neod stopped. */
	restarted: boolean;
	/** How the shell's ssh ended, when the server said so. */
	exitCode: number | null | undefined;
	actions: React.ReactNode;
}) {
	const go = useGo();
	const win = useTerminalWindow();
	const toast = useToast();
	const [busy, setBusy] = useState(false);
	const start = () => {
		setBusy(true);
		trpcClient.terminal.sessions.create
			.mutate({
				target: server.target,
				name: again.name.slice(0, 60),
				...(again.named === undefined ? {} : { named: again.named }),
			})
			.then(
				(session) => {
					rememberTarget(server.target);
					go(win.href(`/terminal/${session.id}`));
				},
				(error: unknown) => {
					setBusy(false);
					toast.error("The session was not opened", error);
				},
			);
	};
	// 255 is ssh's own status: the connection. Any other number is the shell's; without one nothing is known.
	const exited =
		typeof exitCode === "number" && exitCode !== 255 ? exitCode : null;
	const why = () => {
		if (restarted)
			return `neod restarted. Sessions that were not kept in tmux on ${server.name} have ended.`;
		if (exitCode === 255)
			return `The connection to ${server.name} dropped. This session was not kept in tmux on the server, so it has ended.`;
		return exited === null
			? `neod no longer has “${name}”.`
			: `“${name}” on ${server.name} has ended.`;
	};
	return (
		<Banner
			icon="alert-circle"
			tone="bad"
			title={
				exited === null ? "Session ended" : `Process exited (code ${exited})`
			}
			actions={
				<>
					{actions}
					<Button
						size="sm"
						variant="primary"
						loading={busy}
						disabled={busy}
						onClick={start}
					>
						Start again
					</Button>
				</>
			}
		>
			{why()}
			{/* neod starts nothing there any more: that is likely why the shell is gone, and what has to change */}
			{exited === null &&
			!restarted &&
			server.state.blocked &&
			server.state.text
				? ` ${server.state.text}`
				: ""}
		</Banner>
	);
}

/** Under a session that lives in neod: what that means, and how to change it. */
export function KeptNote({ server }: { server: ServerOfSession }) {
	return (
		<div className="trm-kept-note" role="note">
			<Icon name="alert-triangle" size="sm" />
			<span>
				This session lives in neod: it ends if the connection to {server.name}{" "}
				drops or neod restarts.
				{server.noTmux
					? ` Install tmux on ${server.name} to keep sessions there.`
					: ""}
			</span>
		</div>
	);
}
