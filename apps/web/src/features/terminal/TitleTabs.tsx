import type { DeviceInfo, TerminalSession } from "@neo/shared";
import { type ReactNode, useState } from "react";
import { useGo } from "@/components/shell/nav";
import { trpcClient } from "@/lib/trpc";
import { type CloseChoice, CloseTerminalDialog } from "./CloseTerminalDialog";
import { killFailure, otherController } from "./close-ask";
import { TabStrip, useOpenTabs } from "./TabStrip";

type Ask = {
	id: string;
	name: string;
	/** Another device controls the session: it is not killed from here. */
	controlledBy?: string;
	busy?: boolean;
	error?: string;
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
	const { tabs, close } = useOpenTabs(undefined);
	const [ask, setAsk] = useState<Ask | null>(null);

	const closeTab = (id: string) => {
		const listed = sessions?.find((s) => s.id === id);
		if (listed?.state !== "running") {
			close(id);
			return;
		}
		setAsk({
			id,
			name: listed.name,
			controlledBy: otherController(listed, device),
		});
	};

	const answer = async (choice: CloseChoice) => {
		// While the kill runs nothing else can be chosen.
		if (!ask || ask.busy) return;
		if (choice === "cancel") {
			setAsk(null);
			return;
		}
		if (choice === "kill") {
			if (ask.controlledBy !== undefined) return;
			setAsk({ ...ask, busy: true, error: undefined });
			try {
				await trpcClient.terminal.sessions.kill.mutate({ id: ask.id });
			} catch (error) {
				// Still running: the dialog stays with the reason, so the owner can retry, leave it running or cancel.
				setAsk({
					...ask,
					busy: false,
					error: killFailure(error),
				});
				return;
			}
		}
		setAsk(null);
		close(ask.id);
	};

	return {
		bar:
			show && tabs.length > 0 ? (
				<TabStrip
					currentId=""
					tabs={tabs}
					sessions={sessions}
					device={device}
					onOpen={(id) => go(`/terminal/${id}`)}
					onClose={closeTab}
					onNavigate={go}
				/>
			) : undefined,
		dialog: ask ? (
			<CloseTerminalDialog
				name={ask.name}
				busy={ask.busy}
				error={ask.error}
				controlledBy={ask.controlledBy}
				onChoice={(choice) => void answer(choice)}
			/>
		) : null,
	};
}
