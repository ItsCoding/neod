// What a session's menu does, with the questions asked first. The sessions list, the sidebar and the tabs use the same.
import {
	defaultSessionName,
	isServerTarget,
	type TerminalSession,
} from "@neo/shared";
import { type ReactNode, useState } from "react";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { type CloseChoice, CloseTerminalDialog } from "./CloseTerminalDialog";
import {
	forgetSession,
	isSilent,
	killFailure,
	notReached,
	useCloseCalls,
	whereOf,
} from "./close-ask";
import { useSessionContext, useSessionTitles } from "./session-info";
import { attachmentsOf } from "./session-links";

const reason = (error: unknown) => errorText(error, "The request failed.");

export function useRenameSession() {
	const toast = useToast();
	return (id: string, name: string) =>
		void trpcClient.terminal.sessions.rename
			.mutate({ id, name })
			.catch((error: unknown) =>
				toast(errorText(error, "The session was not renamed."), {
					kind: "error",
				}),
			);
}

export function useSessionActions(
	sessions: readonly TerminalSession[] | undefined,
): {
	detach(targets: readonly TerminalSession[]): void;
	/** Asks first. */
	kill(session: TerminalSession): void;
	/** Asks first. */
	forget(session: TerminalSession): void;
	remove(session: TerminalSession): void;
	/** The two questions; render it once. */
	dialog: ReactNode;
} {
	const toast = useToast();
	const titleOf = useSessionTitles(sessions);
	const contextOf = useSessionContext(sessions);
	const [killing, setKilling] = useState<{
		session: TerminalSession;
		busy?: boolean;
		error?: string;
		/** The kill did not reach the session's computer. */
		unreached?: boolean;
	}>();
	const calls = useCloseCalls();
	const [forgetting, setForgetting] = useState<TerminalSession>();
	const nameOf = (session: TerminalSession | undefined) =>
		session ? titleOf(session).full : "";
	const labelOf = (session: TerminalSession) =>
		contextOf(session)?.group.label ?? session.target;

	const detach = (targets: readonly TerminalSession[]) => {
		const calls = targets.flatMap((s) =>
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
					targets.length === 1
						? "Detached"
						: `${targets.length} sessions detached`,
					{ kind: "success", sub: "They keep running on the host" },
				),
			(error: unknown) => toast(reason(error), { kind: "error" }),
		);
	};

	const answerKill = async (choice: CloseChoice) => {
		if (!killing) return;
		const { session } = killing;
		const name = nameOf(session);
		if (choice === "kill") {
			if (killing.busy) return;
			setKilling({ session, busy: true, unreached: killing.unreached });
			const killed = await calls.kill(session.id, name, (error) =>
				setKilling({
					session,
					error: killFailure(error),
					unreached: killing.unreached || notReached(error),
				}),
			);
			if (!killed) return;
			setKilling(undefined);
			toast("Session killed", { kind: "success" });
			return;
		}
		// Cancel, "Leave running" and "Close session" work also while the kill runs: its result is then said as a toast.
		calls.stop();
		setKilling(undefined);
		if (choice === "force") await calls.forget(session.id, name);
	};
	// as the session is now: it may stop answering while the question is open
	const asked =
		sessions?.find((s) => s.id === killing?.session.id) ?? killing?.session;
	const ask = (session: TerminalSession) => {
		calls.stop();
		setKilling({ session });
	};

	const forget = async () => {
		if (!forgetting) return;
		const session = forgetting;
		const name = nameOf(session);
		const after = forgetWords(session, sessions ?? [], labelOf(session)).after;
		// a running one by `forgetSession`: a kill of it that still hangs then has nothing left to say
		if (session.state === "running") await forgetSession(session.id);
		else
			await trpcClient.terminal.sessions.remove.mutate({
				id: session.id,
				forget: false,
			});
		toast(`Forgot “${name}”`, { kind: "success", sub: after });
	};

	const remove = (session: TerminalSession) => {
		const name = nameOf(session);
		void trpcClient.terminal.sessions.remove.mutate({ id: session.id }).then(
			() => toast(`Removed “${name}”`, { kind: "success" }),
			(error: unknown) => toast(reason(error), { kind: "error" }),
		);
	};

	return {
		detach,
		kill: ask,
		forget: setForgetting,
		remove,
		dialog: (
			<>
				{killing && asked ? (
					<CloseTerminalDialog
						name={nameOf(asked)}
						where={whereOf(contextOf(asked), asked)}
						question={`This ends ${asked.kept ? "the shell neod keeps for this session" : `tmux session neo-${asked.id}`} and everything running in it. Detaching keeps it running; killing cannot be undone.`}
						busy={killing.busy}
						error={killing.error}
						silent={isSilent(asked) || killing.unreached}
						onChoice={(choice) => void answerKill(choice)}
					/>
				) : null}
				<ConfirmDialog
					open={forgetting !== undefined}
					onOpenChange={(open) => {
						if (!open) setForgetting(undefined);
					}}
					title={`Forget “${nameOf(forgetting)}”?`}
					message={
						forgetting
							? forgetWords(forgetting, sessions ?? [], labelOf(forgetting)).ask
							: ""
					}
					confirmLabel="Forget session"
					danger
					onConfirm={forget}
				/>
			</>
		),
	};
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
