import type {
	ProcessesOverviewEvent,
	ProcessesOverviewInput,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { boxInput, useShownBox } from "@/features/activity/box-context";
import { readBoxes } from "@/features/activity/useActivityBox";
import { useVisible } from "@/features/activity/useVisible";
import { useConfirm } from "@/features/auth/ConfirmDialog";
import { useRetryWhenAllowed } from "@/lib/allowed-more";
import { isConfirmRequired, neoCode } from "@/lib/errors";
import { meQueryKey } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";
import { useWindowVisible } from "@/lib/window";

export type OverviewSample = Extract<
	ProcessesOverviewEvent,
	{ kind: "sample" }
>;

export type OverviewUnavailable = Extract<
	ProcessesOverviewEvent,
	{ kind: "unavailable" }
>;

export type OverviewState = {
	/** `connecting` until the first message, `reconnecting` after the socket or the subscription dropped. */
	conn: "connecting" | "live" | "reconnecting";
	sample: OverviewSample | null;
	/** The sample is the first since the server was (re)connected to: its latest state, maybe without a look at files. */
	first: boolean;
	/** The helper never answered: there is no list. What it says about the NAS stands all the same. */
	unavailable: OverviewUnavailable | null;
	/** The server refused the subscription (too many open, sign-in not confirmed): final, with its own words; `retry` asks again. */
	refused: string | null;
};

const INITIAL: OverviewState = {
	conn: "connecting",
	sample: null,
	first: false,
	unavailable: null,
	refused: null,
};
const RETRY_MS = 5000;

/**
 * The process overview for the list, while the component is mounted, the page is visible and its app is in front (a
 * minimised window and a phone app behind another stay mounted and ask for nothing). The server leases each
 * subscription for five minutes and ends it with `lease-ended`; this asks again at once. File names and command lines
 * are in these events: none of it is ever logged.
 */
export function useOverview(
	/** Null: nothing of the tab shows the server's live state, and nothing is asked for. */
	view: ProcessesOverviewInput["view"] | null = "processes",
): OverviewState & { retry: () => void } {
	const queryClient = useQueryClient();
	const { requestConfirm } = useConfirm();
	const visible = useVisible();
	const inFront = useWindowVisible();
	const shown = visible && inFront;
	const computer = useShownBox();
	const box = computer?.box ?? "local";
	const name = computer?.name ?? "this host";
	// With the view and the computer it is of: between a change and the effect, the old list must not pass for the new one.
	const of = `${box} ${view}`;
	const [kept, setKept] = useState({ of, state: INITIAL });
	// Bumped by `retry` after a refusal.
	const [attempt, setAttempt] = useState(0);

	// The same once a level is raised again.
	const [allowed, allowedAgain] = useRetryWhenAllowed();

	// biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` and `allowed` are triggers of a new subscription, not values the effect reads
	useEffect(() => {
		const setState = (next: (before: OverviewState) => OverviewState) =>
			setKept((k) => ({ of, state: next(k.state) }));
		setState(() => INITIAL);
		if (!shown || !view) return;
		let subscription: { unsubscribe: () => void } | undefined;
		let retry: ReturnType<typeof setTimeout> | undefined;
		let closed = false;
		// Whether this connection has had a list yet. A new lease is not a new connection.
		let looked = false;
		const subscribe = () => {
			subscription = trpcClient.processes.overview.subscribe(
				{ view, ...boxInput(box) },
				{
					onData(event: ProcessesOverviewEvent) {
						if (event.kind === "lease-ended") {
							subscription?.unsubscribe();
							if (!closed) subscribe();
							return;
						}
						const sample = event.kind === "sample" ? event : null;
						const first = sample !== null && !looked;
						looked ||= sample !== null;
						setState(() => ({
							conn: "live",
							sample,
							first,
							unavailable: event.kind === "unavailable" ? event : null,
							refused: null,
						}));
					},
					onConnectionStateChange({ state: connState }) {
						if (connState !== "connecting") return;
						looked = false;
						setState((s) =>
							s.conn === "live" ? { ...s, conn: "reconnecting" } : s,
						);
					},
					onError(error: unknown) {
						looked = false;
						// Not a socket drop (tRPC reconnects those itself): the server ended the subscription.
						if (neoCode(error) === "UNAUTHENTICATED") {
							void queryClient.invalidateQueries({ queryKey: meQueryKey });
							return;
						}
						// The command lines of every user need a signed-in session: ask for it, then subscribe again.
						if (isConfirmRequired(error)) {
							requestConfirm().then(
								() => {
									if (!closed) subscribe();
								},
								() => {
									if (closed) return;
									setState(() => ({
										...INITIAL,
										conn: "live",
										refused: `Confirm your sign-in to see the processes of ${name}.`,
									}));
								},
							);
							return;
						}
						// A refusal that waiting does not change (too many lists open, the feature is off): final, in the server's words.
						const code = neoCode(error);
						if (
							error instanceof Error &&
							(code === "UNAVAILABLE" ||
								code === "FORBIDDEN" ||
								code === "NOT_FOUND")
						) {
							const refused = error.message;
							if (code === "FORBIDDEN") allowedAgain();
							// of a box: it was removed, and the page goes back to this server
							if (box !== "local" && code === "NOT_FOUND")
								readBoxes(queryClient);
							setState(() => ({ ...INITIAL, conn: "live", refused }));
							return;
						}
						setState((s) => ({ ...s, conn: "reconnecting" }));
						if (!closed) retry = setTimeout(subscribe, RETRY_MS);
					},
				},
			);
		};
		subscribe();
		return () => {
			closed = true;
			clearTimeout(retry);
			subscription?.unsubscribe();
		};
	}, [
		shown,
		view,
		box,
		name,
		of,
		queryClient,
		requestConfirm,
		attempt,
		allowed,
		allowedAgain,
	]);

	const state = kept.of === of ? kept.state : INITIAL;
	return { ...state, retry: () => setAttempt((n) => n + 1) };
}
