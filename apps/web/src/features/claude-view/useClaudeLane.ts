import type { LaneMessage } from "@neo/server";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useRetryWhenAllowed } from "@/lib/allowed-more";
import { neoCode } from "@/lib/errors";
import { meQueryKey } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";
import { emptyLane, type LaneState, reduceLane } from "./lane-store";
import { usePageVisible } from "./useClaudeView";

/** The retries of a lane whose view was refused or ended while the chat is still open: 1 s, 2 s, 4 s, then every 8 s. */
const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 8_000;
/** Attempts in a row before the lane gives up until the next wake-up or tab switch; the error shows from the third. */
const MAX_ATTEMPTS = 12;
const SHOW_ERROR_AFTER = 3;

/**
 * What lanes showed, by terminal, Claude session and agent: a lane that is mounted again (its row moved under the "earlier
 * conversation" divider after /clear) keeps its rows. Bounded; per page load only.
 */
const MEMORY_MAX = 32;
const memory = new Map<string, LaneState>();
/** For tests: lanes that were shown before are forgotten. */
export function forgetLanes(): void {
	memory.clear();
}
const keyOf = (terminalId: string, sessionId: string, agentId: string) =>
	`${terminalId}\u0000${sessionId}\u0000${agentId}`;
function remember(terminalId: string, state: LaneState): void {
	if (state.sessionId === null) return;
	const key = keyOf(terminalId, state.sessionId, state.agentId);
	memory.delete(key);
	memory.set(key, state);
	while (memory.size > MEMORY_MAX) {
		const oldest = memory.keys().next().value;
		if (oldest === undefined) break;
		memory.delete(oldest);
	}
}
function recalled(
	terminalId: string,
	sessionId: string | null,
	agentId: string,
	earlier: boolean,
): LaneState {
	const hit =
		sessionId === null
			? undefined
			: memory.get(keyOf(terminalId, sessionId, agentId));
	const base = hit ?? emptyLane(agentId);
	return earlier
		? { ...base, closed: base.closed ?? "session-changed" }
		: // only "the conversation moved on" is remembered: a pause (watch closed) and a transcript that was missing for a while
			// ("gone") are asked again, so closing and reopening the card can find the agent again
			{
				...base,
				closed: base.closed === "session-changed" ? base.closed : null,
			};
}

/**
 * One agent's lane (`terminal.claude.lane`) while somebody looks at it. The subscription lives while `enabled` (the chat view is
 * in front), the page is visible and the lane is not over. It belongs to the Claude session it was opened in: when the thread
 * moves to another conversation (/clear) the lane keeps its rows and says so, it never asks the new conversation for the agent.
 * The server ends every lane when the watch closes (the Terminal toggle, a sleeping phone); that is a pause, and a lane that is
 * refused because the watch is not there yet tries again with a growing delay.
 */
export function useClaudeLane(
	terminalId: string,
	sessionId: string | null,
	agentId: string,
	enabled: boolean,
	earlier = false,
): { state: LaneState; error: string | null } {
	const queryClient = useQueryClient();
	const shown = usePageVisible();
	const [state, setState] = useState<LaneState>(() =>
		recalled(terminalId, sessionId, agentId, earlier),
	);
	const [error, setError] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	const fails = useRef(0);

	// another terminal or another agent is another lane (a new session alone is not: see above)
	const first = useRef(true);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the ids are the trigger
	useEffect(() => {
		if (first.current) {
			first.current = false;
			return;
		}
		setState(recalled(terminalId, sessionId, agentId, earlier));
		setError(null);
		setAttempt(0);
		fails.current = 0;
	}, [terminalId, agentId]);

	useEffect(() => {
		remember(terminalId, state);
	}, [terminalId, state]);

	// a wake-up or a switch back gives the lane a fresh budget of attempts
	// biome-ignore lint/correctness/useExhaustiveDependencies: the three are the trigger
	useEffect(() => {
		fails.current = 0;
	}, [enabled, shown, sessionId]);

	const ownSession = state.sessionId;
	const frozen =
		earlier ||
		(ownSession !== null && sessionId !== null && ownSession !== sessionId);
	const over = state.closed !== null;
	const [allowed, refused] = useRetryWhenAllowed();
	// biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` and `allowed` are how a retry runs the effect again
	useEffect(() => {
		if (!enabled || !shown || sessionId === null || frozen || over) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const retry = () => {
			if (timer !== undefined || fails.current >= MAX_ATTEMPTS) return;
			const delay = Math.min(
				RETRY_FIRST_MS * 2 ** Math.min(fails.current, 10),
				RETRY_MAX_MS,
			);
			fails.current += 1;
			timer = setTimeout(() => {
				timer = undefined;
				setAttempt((n) => n + 1);
			}, delay);
		};
		const subscription = trpcClient.terminal.claude.lane.subscribe(
			{ id: terminalId, sessionId, agentId },
			{
				onData: (message) => {
					const data = message as LaneMessage;
					if (data.type === "lane-closed" && data.reason === "watch-closed") {
						retry();
						return;
					}
					if (data.type === "lane-snapshot") {
						fails.current = 0;
						setError(null);
					}
					setState((current) => reduceLane(current, data));
				},
				onError: (cause: unknown) => {
					if (neoCode(cause) === "UNAUTHENTICATED")
						void queryClient.invalidateQueries({ queryKey: meQueryKey });
					// refused by the access policy: said at once, and asked again only once this network may do more
					if (neoCode(cause) === "FORBIDDEN") {
						setError((cause as Error).message);
						refused();
						return;
					}
					if (fails.current + 1 >= SHOW_ERROR_AFTER)
						setError(
							cause instanceof Error && cause.message !== ""
								? cause.message
								: "The agent view stopped",
						);
					retry();
				},
				onComplete: () => retry(),
			},
		);
		return () => {
			if (timer !== undefined) clearTimeout(timer);
			subscription.unsubscribe();
		};
	}, [
		terminalId,
		sessionId,
		agentId,
		enabled,
		shown,
		frozen,
		over,
		attempt,
		allowed,
		refused,
		queryClient,
	]);

	const view =
		frozen && state.closed === null
			? { ...state, closed: "session-changed" as const }
			: state;
	return { state: view, error };
}
