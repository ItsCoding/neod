/**
 * Starting a session from "+", the picker, the start screen and the phone's sheets (card 14, 3.5). One start at a time per
 * window and target, so a double press or a slow answer never makes two. Nothing here ends or detaches a session.
 */
import {
	type CreateSessionInput,
	isServerTarget,
	type QuickStart,
	type TerminalSession,
	type TerminalTarget,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useGo } from "@/components/shell/nav";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { useAccess } from "@/features/access/useAccess";
import { trpcClient } from "@/lib/trpc";
import {
	appOfTarget,
	blockedReason,
	isUnseen,
	markSeen,
	NO_NETWORK_REASON,
	plusTarget,
	readLastTarget,
	rememberTarget,
	startAgainInput,
	startInput,
	visibleCommand,
} from "./new-session";
import { sessionsKey, targetsKey, useSessionList } from "./queries";
import { serversKey, useServers } from "./servers/queries";
import { serverState } from "./servers/server-state";
import { useTerminalWindow } from "./useTerminalWindow";

/** `blocked`: nothing was started, `reason` says why. `busy`: the same start is on its way already. */
export type StartResult =
	| { kind: "started"; id: string }
	| { kind: "blocked"; reason: string }
	| { kind: "busy" }
	| { kind: "failed" };

/** The starts that are on their way, over every window of this page. */
const pending = new Set<string>();

export type Starter = ReturnType<typeof useNewSession>;

export function useNewSession() {
	const go = useGo();
	const win = useTerminalWindow();
	const toast = useToast();
	const queryClient = useQueryClient();
	const levels = useAccess()?.levels;
	const targetList = useQuery({
		queryKey: targetsKey,
		queryFn: () => trpcClient.terminal.targets.list.query(),
	});
	const targets = targetList.data;
	/** The last start made through this page. */
	const [started, setStarted] = useState<{ target: string }>();
	const sessions = useSessionList().data;
	const servers = useServers(!!targets?.some((t) => isServerTarget(t.id))).data;
	const [asked, setAsked] = useState<QuickStart>();

	const labelOf = (id: string) =>
		targets?.find((t) => t.id === id)?.label ??
		(id === "host" ? "This host" : id);

	/** Why nothing can be started on a target, as far as is known now. */
	const blockedOf = (
		id: string,
		list: readonly TerminalTarget[] | undefined = targets,
		known = servers,
	): string | undefined => {
		if (!list) return undefined;
		const server = known?.find((s) => s.id === id);
		return blockedReason({
			id,
			targets: list,
			levels,
			server: server ? serverState(server, known ?? [], Date.now()) : undefined,
		});
	};

	/** What "+" would start on, for the session in front of this window (if one is). */
	const plus = (active: TerminalSession | undefined) => {
		const { target, from } = plusTarget(active, readLastTarget());
		return { target, from, label: labelOf(target) };
	};

	/** True where this network may only look: every way to start is off. */
	const viewOnly =
		levels !== undefined &&
		levels.hostTerminal !== "full" &&
		levels.shells !== "full";

	const run = async (
		key: string,
		target: string,
		input: (
			list: readonly TerminalTarget[],
			running: readonly TerminalSession[],
		) => CreateSessionInput,
	): Promise<StartResult> => {
		const lock = `${win.name}\n${key}`;
		if (pending.has(lock)) return { kind: "busy" };
		pending.add(lock);
		try {
			const [list, running, known] = await Promise.all([
				queryClient.fetchQuery({
					queryKey: targetsKey,
					queryFn: () => trpcClient.terminal.targets.list.query(),
					staleTime: 10_000,
				}),
				queryClient.ensureQueryData({
					queryKey: sessionsKey,
					queryFn: () => trpcClient.terminal.sessions.list.query(),
				}),
				isServerTarget(target)
					? queryClient.fetchQuery({
							queryKey: serversKey,
							queryFn: () => trpcClient.sshServers.list.query(),
							staleTime: 10_000,
						})
					: undefined,
			]);
			const reason = blockedOf(target, list, known);
			if (reason) return { kind: "blocked", reason };
			const session = await trpcClient.terminal.sessions.create.mutate(
				input(list, running),
			);
			rememberTarget(target);
			setStarted({ target });
			go(win.href(`/terminal/${session.id}`));
			return { kind: "started", id: session.id };
		} catch (error) {
			toast.error("The session was not started", error);
			// what the list said may be why: a picker opened now shows the targets as they are
			void queryClient.invalidateQueries({ queryKey: targetsKey });
			return { kind: "failed" };
		} finally {
			pending.delete(lock);
		}
	};

	const targetIn = (
		list: readonly TerminalTarget[],
		id: string,
	): TerminalTarget => {
		const found = list.find((t) => t.id === id);
		// `blockedOf` has said so already
		if (!found) throw new Error("neod does not list this target any more.");
		return found;
	};

	/** A plain shell on `target`, or with the folder and command given. */
	const start = (
		target: string,
		extra: { name?: string; cwd?: string; command?: string } = {},
	) =>
		run(
			[target, extra.cwd, extra.command].join("\n"),
			target,
			(list, running) => startInput(targetIn(list, target), running, extra),
		);

	const startAgain = (session: TerminalSession) =>
		run(`again\n${session.id}`, session.target, () => startAgainInput(session));

	const startQuick = (quick: QuickStart) =>
		start(quick.target, {
			name: quick.name,
			...(quick.cwd ? { cwd: quick.cwd } : {}),
			...(quick.command ? { command: quick.command } : {}),
		});

	/** A quick start whose command was changed somewhere else is shown in full first. */
	const runQuickStart = (quick: QuickStart): Promise<StartResult> => {
		// never start it without the command it was not shown
		const reason = quick.withheld
			? "Its command takes full access"
			: blockedOf(quick.target);
		if (reason) return Promise.resolve({ kind: "blocked", reason });
		if (!isUnseen(quick)) return startQuick(quick);
		setAsked(quick);
		return Promise.resolve({ kind: "busy" });
	};

	const dialog: ReactNode = asked ? (
		<ConfirmDialog
			open
			onOpenChange={(open) => {
				if (!open) setAsked(undefined);
			}}
			title={`Run “${asked.name}”?`}
			confirmLabel="Start and run"
			message={
				<div className="trm-qs-ask">
					<p>
						This quick start was made or changed somewhere else. On{" "}
						<b>{labelOf(asked.target)}</b>
						{asked.cwd ? (
							<>
								{" "}
								in <code className="mono">{asked.cwd}</code>
							</>
						) : null}{" "}
						it runs:
					</p>
					<pre className="mono">{visibleCommand(asked.command ?? "")}</pre>
				</div>
			}
			onConfirm={() => {
				const quick = asked;
				markSeen(quick);
				setAsked(undefined);
				void startQuick(quick);
			}}
		/>
	) : null;

	/** A page, as this window writes it: a Terminal address keeps the window's instance. */
	const open = (path: string) =>
		go(path.startsWith("/terminal") ? win.href(path) : path);

	return {
		targets,
		/** The targets are read, and not being read again. */
		targetsRead: !!targets && !targetList.isFetching,
		started,
		sessions,
		servers,
		open,
		/** This window's name for the keyboard commands; undefined in the classic view. */
		window: win.desktop ? win.name : undefined,
		viewOnly,
		noNetworkReason: NO_NETWORK_REASON,
		appOf: (id: string) =>
			appOfTarget(
				id,
				targets?.find((t) => t.id === id),
			),
		labelOf,
		blockedOf,
		plus,
		start,
		startAgain,
		runQuickStart,
		dialog,
	};
}
