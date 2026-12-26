import type { HistoryPage, LiveState, ViewMessage } from "@neo/server";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRetryWhenAllowed } from "@/lib/allowed-more";
import { neoCode } from "@/lib/errors";
import { meQueryKey } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";
import {
	atCap,
	EMPTY_PAGES_MAX,
	EMPTY_VIEW,
	mergeOlder,
	RETRY_MS,
	reduceView,
	type ViewState,
} from "./store";

/** How long the error of a page of older messages stays on screen. */
const PAGE_ERROR_MS = 8_000;

/** A subscription that ended with one of these is not tried again: signing in, a refusal or a changed target will not mend by waiting. */
const NO_RETRY = ["UNAUTHENTICATED", "FORBIDDEN", "NOT_FOUND", "CONFLICT"];

const visible = () =>
	typeof document === "undefined" || document.visibilityState !== "hidden";

/** Whether the page is in front: a hidden tab (a sleeping phone) holds no subscription. */
export function usePageVisible(): boolean {
	const [shown, setShown] = useState(visible);
	useEffect(() => {
		const onChange = () => setShown(visible());
		document.addEventListener("visibilitychange", onChange);
		return () => document.removeEventListener("visibilitychange", onChange);
	}, []);
	return shown;
}

/**
 * The live thread of the Claude Code session in a terminal session (`terminal.claude.watch`). While the page is hidden the
 * subscription is closed; when it is visible again the server opens with a fresh snapshot, which replaces the thread, so a
 * long sleep or a toggle never doubles or loses a row. `loadOlder` pages the history back.
 *
 * A subscription that ends in an error (the server failed, not the socket: the websocket link reopens a dropped socket by itself)
 * is opened again after 1, 2, 5, 10 and then every 30 seconds, at once when the browser comes back online, and never while the view
 * is disabled or hidden. `reconnecting` says so. The error of a page of older messages is `historyError`, apart from `error`.
 */
export function useClaudeView(terminalId: string, enabled: boolean) {
	const queryClient = useQueryClient();
	const shown = usePageVisible();
	const [state, setState] = useState<ViewState>(EMPTY_VIEW);
	const [error, setError] = useState<string | null>(null);
	const [reconnecting, setReconnecting] = useState(false);
	// how many subscriptions failed in a row, and a counter that makes the effect subscribe again
	const failures = useRef(0);
	const [attempt, setAttempt] = useState(0);
	// the error of a page of older messages: the live thread is fine, so it is shown for a moment only
	const [pageError, setPageError] = useState<string | null>(null);
	const [loadingOlder, setLoadingOlder] = useState(false);
	const stateRef = useRef(state);
	stateRef.current = state;
	const loadingRef = useRef(false);
	// counts the snapshots: a page asked before one arrived no longer joins the thread
	const snapshots = useRef(0);

	// another terminal session is another thread
	// biome-ignore lint/correctness/useExhaustiveDependencies: the id is the trigger
	useEffect(() => {
		setState(EMPTY_VIEW);
		setError(null);
		setPageError(null);
		setReconnecting(false);
		failures.current = 0;
	}, [terminalId]);

	useEffect(() => {
		if (pageError === null) return;
		const timer = setTimeout(() => setPageError(null), PAGE_ERROR_MS);
		return () => clearTimeout(timer);
	}, [pageError]);

	const [allowed, refused] = useRetryWhenAllowed();
	// biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` and `allowed` are the triggers of a new subscription
	useEffect(() => {
		if (!enabled || !shown) {
			failures.current = 0;
			setReconnecting(false);
			return;
		}
		if (failures.current === 0) setError(null);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const again = () => {
			timer = undefined;
			setAttempt((n) => n + 1);
		};
		const onOnline = () => {
			if (timer === undefined) return;
			clearTimeout(timer);
			again();
		};
		window.addEventListener("online", onOnline);
		const subscription = trpcClient.terminal.claude.watch.subscribe(
			{ id: terminalId },
			{
				// tRPC's inferred output marks an `unknown` field (a tool call's input) as optional; the server's own type is the truth
				onData: (message) => {
					// a fresh snapshot replaces the thread a failed page was asked of
					if (message.type === "snapshot") {
						snapshots.current++;
						setPageError(null);
					}
					if (failures.current > 0) {
						failures.current = 0;
						setReconnecting(false);
						setError(null);
					}
					setState((current) => reduceView(current, message as ViewMessage));
				},
				onError: (cause: unknown) => {
					if (neoCode(cause) === "UNAUTHENTICATED")
						void queryClient.invalidateQueries({ queryKey: meQueryKey });
					setError(
						cause instanceof Error && cause.message !== ""
							? cause.message
							: "The chat view stopped",
					);
					const code = neoCode(cause);
					if (code === "FORBIDDEN") refused();
					if (code !== undefined && NO_RETRY.includes(code)) {
						setReconnecting(false);
						return;
					}
					const wait =
						RETRY_MS[Math.min(failures.current, RETRY_MS.length - 1)] ?? 30_000;
					failures.current++;
					setReconnecting(true);
					timer = setTimeout(again, wait);
				},
			},
		);
		return () => {
			window.removeEventListener("online", onOnline);
			if (timer !== undefined) clearTimeout(timer);
			subscription.unsubscribe();
		};
	}, [terminalId, enabled, shown, queryClient, attempt, allowed, refused]);

	const loadOlder = useCallback(async () => {
		const first = stateRef.current;
		if (!first.sessionId || !first.olderCursor || loadingRef.current) return;
		if (atCap(first)) return;
		const sessionId = first.sessionId;
		loadingRef.current = true;
		setLoadingOlder(true);
		try {
			// a page of rows the thread already holds brings nothing: read on, up to a few pages, so one press finds something new
			const known = new Set(first.items.map((item) => item.id));
			const epoch = snapshots.current;
			let cursor: string | null = first.olderCursor;
			for (let pages = 0; pages < EMPTY_PAGES_MAX && cursor; pages++) {
				const asked: string = cursor;
				const page = (await trpcClient.terminal.claude.history.query({
					id: terminalId,
					sessionId,
					cursor: asked,
				})) as HistoryPage;
				// a snapshot that arrived meanwhile moved the cursor: this page no longer joins the thread
				const joined = snapshots.current === epoch;
				setState((current) =>
					current.sessionId === sessionId && current.olderCursor === asked
						? mergeOlder(current, page)
						: current,
				);
				const fresh = page.items.some(
					(item) => item.lane === "main" && !known.has(item.id),
				);
				for (const item of page.items) known.add(item.id);
				if (fresh || !page.cursor || !joined) break;
				cursor = page.cursor;
			}
		} catch (cause) {
			setPageError(
				cause instanceof Error && cause.message !== ""
					? cause.message
					: "Older messages could not be loaded",
			);
		} finally {
			loadingRef.current = false;
			setLoadingOlder(false);
		}
	}, [terminalId]);

	return {
		state,
		error,
		historyError: pageError,
		loadOlder,
		loadingOlder,
		reconnecting,
	};
}

/**
 * Does Claude Code run in this terminal session (`terminal.claude.probe`, looked at again every 15 s while enabled). A probe that
 * cannot reach the machine (or fails) says nothing about Claude: the last definite answer stands, so the chat and its thread stay
 * and recover by themselves. Only a definite "none" takes the chat away, and a disabled probe (an ended session) is never present.
 */
export function useClaudeProbe(
	terminalId: string,
	enabled: boolean,
): { present: boolean; state: LiveState | null } {
	const query = useQuery({
		queryKey: ["terminal", "claude", "probe", terminalId],
		queryFn: () => trpcClient.terminal.claude.probe.query({ id: terminalId }),
		enabled,
		retry: false,
		refetchInterval: enabled ? 15_000 : false,
	});
	const known = useRef<{ id: string; present: boolean } | null>(null);
	const data = query.data;
	if (data && data.state !== "unreachable")
		known.current = { id: terminalId, present: data.present };
	if (!enabled || !data) return { present: false, state: null };
	const present =
		data.state === "unreachable"
			? known.current?.id === terminalId && known.current.present
			: data.present;
	return { present, state: data.state };
}
