import type { DeviceInfo, TerminalSession } from "@neo/shared";
import { type ReactNode, useEffect, useState } from "react";
import { useGo } from "@/components/shell/nav";
import { type CloseChoice, CloseTerminalDialog } from "./CloseTerminalDialog";
import {
	isSilent,
	killFailure,
	notReached,
	useCloseCalls,
	whereOf,
} from "./close-ask";
import { NewTabButton } from "./NewTabButton";
import { useTargetColours } from "./servers/queries";
import { useSessionActions } from "./session-actions";
import { useSessionContext, useSessionTitles } from "./session-info";
import { TabStrip } from "./TabStrip";
import { useTabMoves } from "./tab-moves";
import { useNewSession } from "./useNewSession";
import { useOpenTabs, useTerminalWindow } from "./useTerminalWindow";
import {
	useSeenController,
	useSessionNow,
	useWindowClose,
} from "./window-close";
// the tab strip's rules: the screens that show these tabs (the sessions list is one) may not have loaded the Terminal yet
import "./terminal.css";

type Ask = {
	id: string;
	name: string;
	busy?: boolean;
	error?: string;
	/** The kill did not reach the session's computer. */
	unreached?: boolean;
};

/**
 * The open sessions as the window's title bar on a screen that is not a session (the welcome screen, New session): the same
 * tabs as on a session, none of them the open one. Closing a tab of a running session asks whether to kill it or leave it
 * running, as it does on a session. `show` false (the phone has no tabs) renders none; the hook is called all the same.
 */
export function useTitleTabs({
	sessions,
	device,
	show,
}: {
	/** Undefined while the list loads. */
	sessions: readonly TerminalSession[] | undefined;
	device: DeviceInfo;
	show: boolean;
}): { bar: ReactNode | undefined; dialog: ReactNode } {
	const go = useGo();
	const win = useTerminalWindow();
	const starter = useNewSession();
	const { tabs, close, reorder } = useOpenTabs(undefined, sessions);
	const moves = useTabMoves(sessions);
	const titleOf = useSessionTitles(sessions, tabs);
	const contextOf = useSessionContext(sessions);
	const actions = useSessionActions(sessions);
	const colourOf = useTargetColours(sessions);
	const [ask, setAsk] = useState<Ask | null>(null);
	const calls = useCloseCalls();
	// Closing the window from this screen asks about the same tabs.
	const windowClose = useWindowClose({ sessions, device, busy: ask !== null });

	/** A running session is asked about; any other tab just goes. */
	const closeTab = (id: string) => {
		const listed = sessions?.find((s) => s.id === id);
		if (listed?.state !== "running") {
			close(id);
			return;
		}
		setAsk({ id, name: titleOf(listed).full });
	};
	// The question goes by what is true now: a tab dragged to another window takes its question along.
	const sessionNow = useSessionNow(device);
	const askedNow = ask ? sessionNow(ask.id) : undefined;
	const askedMoved = askedNow?.here === false && !ask?.busy;
	useEffect(() => {
		if (askedMoved) setAsk(null);
	}, [askedMoved]);
	const askedBy = useSeenController(ask?.id, askedNow?.controlledBy);

	const answer = async (choice: CloseChoice) => {
		if (!ask) return;
		// Also while a kill runs: its result is then said as a toast.
		if (choice === "cancel") {
			calls.stop();
			setAsk(null);
			return;
		}
		const at = sessionNow(ask.id);
		if (!at.here) {
			setAsk(null);
			return;
		}
		if (choice === "force") {
			if (at.controlledBy !== undefined) return;
			calls.stop();
			setAsk(null);
			if (await calls.forget(ask.id, ask.name)) close(ask.id);
			return;
		}
		if (choice === "kill") {
			if (at.controlledBy !== undefined || ask.busy) return;
			setAsk({ ...ask, busy: true, error: undefined });
			const killed = await calls.kill(ask.id, ask.name, (error) =>
				// Still running: the dialog stays with the reason, so the owner can retry, leave it running or cancel.
				setAsk({
					...ask,
					busy: false,
					error: killFailure(error),
					unreached: ask.unreached || notReached(error),
				}),
			);
			if (!killed) return;
		} else {
			calls.stop();
		}
		setAsk(null);
		close(ask.id);
	};
	const asked = sessions?.find((s) => s.id === ask?.id);

	return {
		bar:
			// "+" is there with no tab too; a network that may only look has no tabs to show (card 14, 6)
			show && !starter.viewOnly ? (
				<TabStrip
					currentId=""
					tabs={tabs}
					sessions={sessions}
					device={device}
					onOpen={(id) => go(win.href(`/terminal/${id}`))}
					onClose={closeTab}
					// "Kill session…" is the same question; it is offered for running sessions only.
					onKill={closeTab}
					onAction={(action, of) => {
						if (action === "detach") actions.detach([of]);
						else if (action === "forget") actions.forget(of);
						else {
							actions.remove(of);
							close(of.id);
						}
					}}
					onReorder={reorder}
					moves={moves}
					windowNumber={win.number}
					colourOf={colourOf}
					commandWindow={starter.window}
					newTab={<NewTabButton starter={starter} active={undefined} />}
				/>
			) : undefined,
		dialog: (
			<>
				{starter.dialog}
				{windowClose}
				{actions.dialog}
				{ask ? (
					<CloseTerminalDialog
						name={ask.name}
						kept={sessions?.find((s) => s.id === ask.id)?.kept}
						busy={ask.busy}
						error={ask.error}
						silent={isSilent(asked) || ask.unreached}
						where={asked ? whereOf(contextOf(asked), asked) : undefined}
						controlledBy={askedBy}
						onChoice={(choice) => void answer(choice)}
					/>
				) : null}
			</>
		),
	};
}
