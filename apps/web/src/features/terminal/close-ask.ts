import type { DeviceInfo, TerminalSession } from "@neo/shared";
import { useEffect, useMemo, useRef } from "react";
import { useToast } from "@/components/ui/toast";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import type { SessionContext } from "./session-info";

/**
 * The close question of a running session (kill it or leave it running) is asked by the session's own tab strip and by the
 * title-bar tabs of the screens that are not a session. What both rely on lives here.
 */

/** The label of the device that controls the session, when that is not this one: such a session is not killed from here. */
export function otherController(
	session: TerminalSession | null | undefined,
	device: DeviceInfo,
): string | undefined {
	return session?.controller && session.controller.device.id !== device.id
		? session.controller.device.label
		: undefined;
}

/** What the dialog shows when the kill was refused: the server's words, or a plain sentence. */
export function killFailure(error: unknown): string {
	return error instanceof Error
		? error.message
		: "The session could not be killed";
}

/** The kill was refused because the session's computer could not be reached: it can be closed without it. */
export const notReached = (error: unknown): boolean =>
	neoCode(error) === "UNAVAILABLE";

/** neod knows that the session's computer does not answer. A shell that neod holds is always killed, never just dropped. */
export const isSilent = (
	session: TerminalSession | null | undefined,
): boolean => session?.answering?.state === "silent" && !session.kept;

/** The computer of a session as the close question names it: a box that is away, else the session's own. */
export const whereOf = (
	context: SessionContext | undefined,
	session: TerminalSession,
): string => context?.group.away ?? context?.group.label ?? session.target;

/** How often each session was taken off the list in this page (or is being taken off). */
const forgets = new Map<string, number>();
/** The sessions this page has taken off itself: its own message said so already. */
const forgotten = new Set<string>();
/** True once for a session taken off the list here. */
export const takeForgottenHere = (id: string): boolean => forgotten.delete(id);

/** Takes a running session off neod's list without ending it. Nothing is ended later either. */
export const forgetSession = async (id: string): Promise<void> => {
	const before = forgets.get(id) ?? 0;
	forgets.set(id, before + 1);
	forgotten.add(id);
	try {
		await trpcClient.terminal.sessions.remove.mutate({ id, forget: true });
	} catch (error) {
		forgets.set(id, before);
		forgotten.delete(id);
		throw error;
	}
};

/** The sessions this page has ended itself: its own message said so already. */
const ended = new Set<string>();
/** True once for a session ended here. */
export const takeEndedHere = (id: string): boolean => ended.delete(id);

/** Ends a session. Marked before the call: the list may drop it before the answer is here. */
export const endSession = async (id: string): Promise<void> => {
	ended.add(id);
	try {
		await trpcClient.terminal.sessions.kill.mutate({ id });
	} catch (error) {
		ended.delete(id);
		throw error;
	}
};

/**
 * Asked before a kill: whether the session was taken off the list since. Such a kill, when it fails, has nothing left to
 * say: the owner closed the session knowing that it may run on.
 */
export function watchForget(id: string): () => boolean {
	const before = forgets.get(id) ?? 0;
	return () => (forgets.get(id) ?? 0) !== before;
}

/**
 * Whether the question something was started for is still on screen when that comes back: `start()` gives the check,
 * `stop()` says the question was answered. Leaving the page answers it too.
 */
export function useTurn() {
	const turn = useRef(0);
	useEffect(
		() => () => {
			turn.current += 1;
		},
		[],
	);
	return useMemo(
		() => ({
			start: () => {
				turn.current += 1;
				const mine = turn.current;
				return () => turn.current === mine;
			},
			stop: () => {
				turn.current += 1;
			},
		}),
		[],
	);
}

/** The calls of the close question of one session. The question can be answered or left while they run. */
export function useCloseCalls() {
	const toast = useToast();
	const turn = useTurn();
	return {
		/** The question was cancelled or answered otherwise: a kill still under way says its result as a toast. */
		stop: turn.stop,
		/**
		 * True: killed, and the question is still there to go on with. False: nothing is left to do, `failed` got the error
		 * or a toast said what came of it.
		 */
		kill: async (
			id: string,
			name: string,
			failed: (error: unknown) => void,
		): Promise<boolean> => {
			const still = turn.start();
			const forgotten = watchForget(id);
			try {
				await endSession(id);
			} catch (error) {
				if (still()) failed(error);
				else if (!forgotten())
					toast(`“${name}” was not killed`, {
						kind: "error",
						sub: killFailure(error),
					});
				return false;
			}
			if (still()) return true;
			toast(`Killed “${name}”`, { kind: "success" });
			return false;
		},
		/** "Close session". False: neod refused (the computer answers again), and a toast says so. */
		forget: async (id: string, name: string): Promise<boolean> => {
			try {
				await forgetSession(id);
				return true;
			} catch (error) {
				toast.error(`“${name}” was not closed`, error);
				return false;
			}
		},
	};
}
