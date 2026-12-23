import type { DeviceInfo, TerminalSession } from "@neo/shared";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { trpcClient } from "@/lib/trpc";
import { useWindow } from "@/lib/window";
import {
	CloseTerminalDialog,
	CloseWindowDialog,
	type WindowCloseChoice,
	type WindowSession,
} from "./CloseTerminalDialog";
import { killFailure, otherController } from "./close-ask";
import { useTerminalLists, useTerminalWindow } from "./useTerminalWindow";
import { removeTab, updateTerminalWindows } from "./windows";

/** The session on screen, for the page that shows one. */
export type CurrentSession = {
	id: string;
	/** As the page knows it: it may be attached before the list has it. */
	session: TerminalSession | null | undefined;
	/** This page is connected to it and it runs. */
	askable: boolean;
	detach(): void;
};

type Ask = {
	sessions: WindowSession[];
	step: "close" | "kill";
	busy?: boolean;
	error?: string;
	resolve: (close: boolean) => void;
};

const NO_TABS: readonly string[] = [];

/**
 * The one question of a Terminal window that is closed (spec 14, 3.4), about every running session among its tabs. Each
 * page of a window uses it, and a window shows one page at a time. Returns the dialog while it is asked. Nothing is
 * ended unless the owner picks a kill here.
 */
export function useWindowClose({
	sessions,
	device,
	current,
	busy,
}: {
	/** Undefined while the list loads. */
	sessions: readonly TerminalSession[] | undefined;
	device: DeviceInfo;
	current?: CurrentSession;
	/** Another question of the page is open: the window stays. */
	busy: boolean;
}): ReactNode {
	const win = useWindow();
	const { name } = useTerminalWindow();
	const tabs = useTerminalLists()[name] ?? NO_TABS;

	const ids =
		current && !tabs.includes(current.id) && current.askable
			? [...tabs, current.id]
			: tabs;
	const running = ids.flatMap((id) => {
		const session =
			sessions?.find((s) => s.id === id) ??
			(id === current?.id && current.askable ? current.session : undefined);
		return session?.state === "running" ? [session] : [];
	});
	// The page's only session, never connected to or already left: nothing to ask.
	const asked =
		running.length === 1 &&
		running[0]?.id === current?.id &&
		current?.askable === false
			? []
			: running;

	const [ask, setAsk] = useState<Ask | null>(null);
	const open = useRef(false);
	const latest = useRef({ asked, busy });
	latest.current = { asked, busy };
	const register = win?.registerCloseGuard;
	const any = asked.length > 0;
	// Registered once there is something to ask, so it runs after the frame's own question about unsaved work.
	useEffect(() => {
		if (!register || !any) return;
		return register(() => {
			// A second request while a question is open keeps the window.
			if (open.current || latest.current.busy) return Promise.resolve(false);
			open.current = true;
			return new Promise<boolean>((resolve) =>
				setAsk({
					step: "close",
					resolve,
					sessions: latest.current.asked.map((s) => ({
						id: s.id,
						name: s.name,
						controlledBy: otherController(s, device),
					})),
				}),
			);
		});
	}, [register, any, device]);

	if (!ask) return null;
	const answer = (close: boolean) => {
		open.current = false;
		setAsk(null);
		ask.resolve(close);
	};
	const leave = () => {
		if (current?.askable) current.detach();
		answer(true);
	};

	const kill = async () => {
		setAsk({ ...ask, busy: true, error: undefined });
		const killed: string[] = [];
		const failed: string[] = [];
		for (const session of ask.sessions) {
			if (session.controlledBy !== undefined) continue;
			try {
				await trpcClient.terminal.sessions.kill.mutate({ id: session.id });
				killed.push(session.id);
			} catch (error) {
				failed.push(
					ask.sessions.length === 1
						? killFailure(error)
						: `${session.name}: ${killFailure(error)}`,
				);
			}
		}
		updateTerminalWindows((lists) =>
			killed.reduce((next, id) => removeTab(next, name, id), lists),
		);
		if (failed.length === 0) {
			// What another device controls runs on; this device lets go of it.
			if (current?.askable && !killed.includes(current.id)) current.detach();
			answer(true);
			return;
		}
		// Still running: the dialog stays with the reason, and the window with it.
		setAsk({
			...ask,
			sessions: ask.sessions.filter((s) => !killed.includes(s.id)),
			busy: false,
			error: failed.join("; "),
		});
	};

	const [only, ...more] = ask.sessions;
	if (only && more.length === 0 && ask.step === "close")
		return (
			<CloseTerminalDialog
				name={only.name}
				busy={ask.busy}
				error={ask.error}
				controlledBy={only.controlledBy}
				onChoice={(choice) => {
					if (ask.busy) return;
					if (choice === "cancel") answer(false);
					else if (choice === "leave") leave();
					else if (only.controlledBy === undefined) void kill();
				}}
			/>
		);
	const onChoice = (choice: WindowCloseChoice) => {
		// While the kills run nothing else can be chosen.
		if (ask.busy) return;
		if (choice === "cancel") answer(false);
		else if (choice === "close") leave();
		else if (choice === "kill") void kill();
		else
			setAsk({
				...ask,
				step: choice === "ask-kill" ? "kill" : "close",
				error: undefined,
			});
	};
	return (
		<CloseWindowDialog
			sessions={ask.sessions}
			step={ask.step}
			busy={ask.busy}
			error={ask.error}
			onChoice={onChoice}
		/>
	);
}
