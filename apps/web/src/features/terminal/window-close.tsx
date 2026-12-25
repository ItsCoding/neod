import type { DeviceInfo, TerminalSession } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { useToast } from "@/components/ui/toast";
import { trpcClient } from "@/lib/trpc";
import { useWindow } from "@/lib/window";
import {
	CloseTerminalDialog,
	CloseWindowDialog,
	type WindowCloseChoice,
	type WindowSession,
} from "./CloseTerminalDialog";
import {
	forgetSession,
	isSilent,
	killFailure,
	notReached,
	otherController,
	useTurn,
	watchForget,
	whereOf,
} from "./close-ask";
import { sessionsKey } from "./queries";
import { useSessionContext, useSessionTitles } from "./session-info";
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
	/**
	 * The shape, decided when the question opens: one session's dialog, or the window's list. A change from outside never
	 * turns one into the other, so no button changes under a click that is on its way.
	 */
	single: boolean;
	/** Who was seen to control a session while the question was open: that one stays without a kill. */
	taken: Readonly<Record<string, string>>;
	step: "close" | "kill";
	/** Set while the kills run: the rows as they were at the click. */
	busy?: WindowSession[];
	error?: string;
	/** Those whose kill did not reach their computer: they can be closed without it. */
	unreached?: readonly string[];
};

const NO_TABS: readonly string[] = [];

/**
 * Who controls the session of the open question about one tab, kept once seen: another device letting go never puts a
 * kill button under a click that is on its way.
 */
export function useSeenController(
	id: string | undefined,
	now: string | undefined,
) {
	const [seen, setSeen] = useState<{ id: string; by: string }>();
	useEffect(() => {
		if (id === undefined) setSeen(undefined);
		else if (now !== undefined) setSeen({ id, by: now });
	}, [id, now]);
	return now ?? (seen && seen.id === id ? seen.by : undefined);
}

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
	const titleOf = useSessionTitles(sessions, tabs);
	const contextOf = useSessionContext(sessions);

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
	const toast = useToast();
	const turn = useTurn();
	/** The close that waits for the answer; set while a question is open. */
	const pending = useRef<(close: boolean) => void>(undefined);
	const answer = useCallback(
		(close: boolean) => {
			turn.stop();
			pending.current?.(close);
			pending.current = undefined;
			setAsk(null);
		},
		[turn],
	);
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
				const ids = latest.current.asked.map((s) => s.id);
				setAsk({ step: "close", ids, single: ids.length === 1, taken: {} });
			});
		});
	}, [register, any]);

	/** The row of a session, if it is still one this window's question is about. */
	const row = (id: string): WindowSession | undefined => {
		const { here, session, controlledBy } = now(id);
		return here && session?.state === "running"
			? {
					id,
					name: titleOf(session).full,
					kept: session.kept,
					controlledBy: controlledBy ?? ask?.taken[id],
					silent: isSilent(session) || ask?.unreached?.includes(id) === true,
					where: whereOf(contextOf(session), session),
				}
			: undefined;
	};
	const rows = ask?.busy ?? ask?.ids.flatMap((id) => row(id) ?? []) ?? [];
	const nothingLeft = ask !== null && rows.length === 0;
	useEffect(() => {
		if (nothingLeft) answer(false);
	}, [nothingLeft, answer]);

	// What the outside changed for good: who was seen to control a session, and "Kill all" with nothing left to kill.
	useEffect(() => {
		if (!ask || ask.busy || nothingLeft) return;
		const seen = rows.filter(
			(s) => s.controlledBy !== undefined && !(s.id in ask.taken),
		);
		const back =
			ask.step === "kill" && rows.every((s) => s.controlledBy !== undefined);
		if (seen.length === 0 && !back) return;
		setAsk({
			...ask,
			step: back ? "close" : ask.step,
			taken: {
				...ask.taken,
				...Object.fromEntries(seen.map((s) => [s.id, s.controlledBy ?? ""])),
			},
		});
	});

	if (!ask || nothingLeft) return null;
	const leave = () => {
		if (current?.askable) current.detach();
		answer(true);
	};

	const kill = async () => {
		const asking = turn.start();
		setAsk({ ...ask, busy: rows, error: undefined });
		const killed: string[] = [];
		const failed: string[] = [];
		const unreached = [...(ask.unreached ?? [])];
		const fail = (session: WindowSession, why: string) =>
			failed.push(rows.length === 1 ? why : `${session.name}: ${why}`);
		// Only what the question showed as killable, and of that only what still is at the moment of its own kill.
		for (const session of rows) {
			if (session.controlledBy !== undefined) continue;
			if (!asking()) break;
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
			const forgotten = watchForget(session.id);
			try {
				await trpcClient.terminal.sessions.kill.mutate({ id: session.id });
				killed.push(session.id);
			} catch (error) {
				// closed meanwhile: that it was not killed is what the owner chose
				if (forgotten()) continue;
				fail(session, killFailure(error));
				if (notReached(error)) unreached.push(session.id);
			}
		}
		updateTerminalWindows((lists) =>
			killed.reduce((next, id) => removeTab(next, name, id), lists),
		);
		// The question was cancelled or answered otherwise while the kills ran: what came of them is said on its own.
		if (!asking()) {
			const done = rows.filter((s) => killed.includes(s.id));
			if (done.length > 0)
				toast(`Killed ${done.map((s) => `“${s.name}”`).join(", ")}`, {
					kind: "success",
				});
			if (failed.length > 0)
				toast(
					rows.length === 1
						? `“${rows[0]?.name}” was not killed`
						: "Not killed",
					{ kind: "error", sub: failed.join("; ") },
				);
			return;
		}
		if (failed.length === 0) {
			// What another device controls runs on; this device lets go of it.
			if (current?.askable && !killed.includes(current.id)) current.detach();
			answer(true);
			return;
		}
		// Still running: the dialog stays with the reason, and the window with it.
		const left = ask.ids.filter((id) => !killed.includes(id) && row(id));
		setAsk({
			...ask,
			ids: left,
			single: left.length === 1,
			busy: undefined,
			error: failed.join("; "),
			unreached,
		});
	};

	// "Close session", offered when nothing that could be killed is on a computer that answers: those leave neod's list,
	// their computers are not waited for, and the window closes.
	const force = () => {
		const gone = rows.filter((s) => s.controlledBy === undefined && s.silent);
		if (current?.askable && !gone.some((s) => s.id === current.id))
			current.detach();
		answer(true);
		for (const session of gone)
			void forgetSession(session.id).then(
				() =>
					updateTerminalWindows((lists) => removeTab(lists, name, session.id)),
				(error: unknown) =>
					toast.error(`“${session.name}” was not closed`, error),
			);
	};

	const killing = ask.busy !== undefined;
	const step = rows.some((s) => s.controlledBy === undefined)
		? ask.step
		: "close";
	const [only] = rows;
	if (only && ask.single && step === "close")
		return (
			<CloseTerminalDialog
				name={only.name}
				kept={only.kept}
				busy={killing}
				error={ask.error}
				silent={only.silent}
				where={only.where}
				controlledBy={only.controlledBy}
				onChoice={(choice) => {
					if (choice === "cancel") answer(false);
					else if (choice === "leave") leave();
					else if (choice === "force") force();
					else if (!killing) void kill();
				}}
			/>
		);
	const onChoice = (choice: WindowCloseChoice) => {
		// Cancel, leaving them running and "Close session" work also while the kills run.
		if (choice === "cancel") answer(false);
		else if (choice === "close") leave();
		else if (choice === "force") force();
		else if (killing) return;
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
