import type { DeviceInfo, TerminalSession } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { trpcClient } from "@/lib/trpc";
import { useWindow } from "@/lib/window";
import {
	CloseTerminalDialog,
	CloseWindowDialog,
	type WindowCloseChoice,
	type WindowSession,
} from "./CloseTerminalDialog";
import { killFailure, otherController } from "./close-ask";
import { sessionsKey } from "./queries";
import { useTerminalLists, useTerminalWindow } from "./useTerminalWindow";
import {
	ownerOf,
	readTerminalWindows,
	removeTab,
	updateTerminalWindows,
} from "./windows";

/** The session on screen, for the page that shows one. */
export type CurrentSession = {
	id: string;
	/** As the page knows it: it may be attached before the list has it. */
	session: TerminalSession | null | undefined;
	/** This page is connected to it and it runs. */
	askable: boolean;
	detach(): void;
};

/**
 * A session as it is at this moment, for a question that is open about it: whether it is still a tab of this window, and
 * who controls it. The tab strip stays usable while a question is open, and other devices do not wait for it, so
 * nothing is decided by what was true when it was opened.
 */
export function useSessionNow(
	device: DeviceInfo,
	current?: Pick<CurrentSession, "id" | "session">,
) {
	const { name } = useTerminalWindow();
	const queryClient = useQueryClient();
	return (id: string) => {
		const owner = ownerOf(readTerminalWindows(), id);
		const session =
			queryClient
				.getQueryData<TerminalSession[]>(sessionsKey)
				?.find((s) => s.id === id) ??
			(id === current?.id ? (current.session ?? undefined) : undefined);
		return {
			// The open session counts while no list holds it yet.
			here: owner === name || (owner === undefined && id === current?.id),
			session,
			controlledBy: otherController(session, device),
		};
	};
}

type Ask = {
	/** The sessions the question was opened about; which of them it is still about is worked out on every render. */
	ids: string[];
	step: "close" | "kill";
	/** Set while the kills run: the rows as they were at the click. */
	busy?: WindowSession[];
	error?: string;
};

const NO_TABS: readonly string[] = [];

/**
 * The one question of a Terminal window that is closed (spec 14, 3.4), about every running session among its tabs. Each
 * page of a window uses it, and a window shows one page at a time. Returns the dialog while it is asked. Nothing is
 * ended unless the owner picks a kill here, and then only what is still in this window and controlled from here.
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
	const now = useSessionNow(device, current);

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
	/** The close that waits for the answer; set while a question is open. */
	const pending = useRef<(close: boolean) => void>(undefined);
	const answer = useCallback((close: boolean) => {
		pending.current?.(close);
		pending.current = undefined;
		setAsk(null);
	}, []);
	// The page goes (the session on screen moved to another window): the question goes with it, and the answer is no.
	useEffect(
		() => () => {
			pending.current?.(false);
			pending.current = undefined;
		},
		[],
	);

	const latest = useRef({ asked, busy });
	latest.current = { asked, busy };
	const register = win?.registerCloseGuard;
	const any = asked.length > 0;
	// Registered once there is something to ask, so it runs after the frame's own question about unsaved work.
	useEffect(() => {
		if (!register || !any) return;
		return register(() => {
			// A second request while a question is open keeps the window.
			if (pending.current || latest.current.busy) return Promise.resolve(false);
			return new Promise<boolean>((resolve) => {
				pending.current = resolve;
				setAsk({ step: "close", ids: latest.current.asked.map((s) => s.id) });
			});
		});
	}, [register, any]);

	/** The row of a session, if it is still one this window's question is about. */
	const row = (id: string): WindowSession | undefined => {
		const { here, session, controlledBy } = now(id);
		return here && session?.state === "running"
			? { id, name: session.name, controlledBy }
			: undefined;
	};
	const rows = ask?.busy ?? ask?.ids.flatMap((id) => row(id) ?? []) ?? [];
	const nothingLeft = ask !== null && rows.length === 0;
	useEffect(() => {
		if (nothingLeft) answer(false);
	}, [nothingLeft, answer]);

	if (!ask || nothingLeft) return null;
	const leave = () => {
		if (current?.askable) current.detach();
		answer(true);
	};

	const kill = async () => {
		setAsk({ ...ask, busy: rows, error: undefined });
		const killed: string[] = [];
		const failed: string[] = [];
		const fail = (session: WindowSession, why: string) =>
			failed.push(rows.length === 1 ? why : `${session.name}: ${why}`);
		// Only what the question showed as killable, and of that only what still is at the moment of its own kill.
		for (const session of rows) {
			if (session.controlledBy !== undefined) continue;
			if (!pending.current) break;
			const still = row(session.id);
			// Gone to another window, or ended: not this window's to end.
			if (!still) continue;
			if (still.controlledBy !== undefined) {
				fail(
					session,
					`${still.controlledBy} controls it now, so it was not killed`,
				);
				continue;
			}
			try {
				await trpcClient.terminal.sessions.kill.mutate({ id: session.id });
				killed.push(session.id);
			} catch (error) {
				fail(session, killFailure(error));
			}
		}
		updateTerminalWindows((lists) =>
			killed.reduce((next, id) => removeTab(next, name, id), lists),
		);
		if (!pending.current) return;
		if (failed.length === 0) {
			// What another device controls runs on; this device lets go of it.
			if (current?.askable && !killed.includes(current.id)) current.detach();
			answer(true);
			return;
		}
		// Still running: the dialog stays with the reason, and the window with it.
		setAsk({
			...ask,
			ids: ask.ids.filter((id) => !killed.includes(id)),
			busy: undefined,
			error: failed.join("; "),
		});
	};

	const killing = ask.busy !== undefined;
	const step = rows.some((s) => s.controlledBy === undefined)
		? ask.step
		: "close";
	const [only, ...more] = rows;
	if (only && more.length === 0 && step === "close")
		return (
			<CloseTerminalDialog
				name={only.name}
				busy={killing}
				error={ask.error}
				controlledBy={only.controlledBy}
				onChoice={(choice) => {
					if (killing) return;
					if (choice === "cancel") answer(false);
					else if (choice === "leave") leave();
					else void kill();
				}}
			/>
		);
	const onChoice = (choice: WindowCloseChoice) => {
		// While the kills run nothing else can be chosen.
		if (killing) return;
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
			sessions={rows}
			step={step}
			busy={killing}
			error={ask.error}
			onChoice={onChoice}
		/>
	);
}
