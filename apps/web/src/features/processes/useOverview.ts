import type {
	ProcessesOverviewEvent,
	ProcessesOverviewInput,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useVisible } from "@/features/activity/useVisible";
import { useConfirm } from "@/features/auth/ConfirmDialog";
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
	/** The helper never answered: there is no list. What it says about the NAS stands all the same. */
	unavailable: OverviewUnavailable | null;
	/** The server refused the subscription (too many open, sign-in not confirmed): final, with its own words; `retry` asks again. */
	refused: string | null;
};

const INITIAL: OverviewState = {
	conn: "connecting",
	sample: null,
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
	view: ProcessesOverviewInput["view"] = "processes",
): OverviewState & { retry: () => void } {
	const queryClient = useQueryClient();
	const { requestConfirm } = useConfirm();
	const visible = useVisible();
	const inFront = useWindowVisible();
	const shown = visible && inFront;
	const [state, setState] = useState<OverviewState>(INITIAL);
	// Bumped by `retry` after a refusal.
	const [attempt, setAttempt] = useState(0);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the trigger of "Try again", not a value the effect reads
	useEffect(() => {
		setState(INITIAL);
		if (!shown) return;
		let subscription: { unsubscribe: () => void } | undefined;
		let retry: ReturnType<typeof setTimeout> | undefined;
		let closed = false;
		const subscribe = () => {
			subscription = trpcClient.processes.overview.subscribe(
				{ view },
				{
					onData(event: ProcessesOverviewEvent) {
						if (event.kind === "lease-ended") {
							subscription?.unsubscribe();
							if (!closed) subscribe();
							return;
						}
						setState({
							conn: "live",
							sample: event.kind === "sample" ? event : null,
							unavailable: event.kind === "unavailable" ? event : null,
							refused: null,
						});
					},
					onConnectionStateChange({ state: connState }) {
						if (connState !== "connecting") return;
						setState((s) =>
							s.conn === "live" ? { ...s, conn: "reconnecting" } : s,
						);
					},
					onError(error: unknown) {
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
									setState({
										...INITIAL,
										conn: "live",
										refused:
											"Confirm your sign-in to see the processes of this host.",
									});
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
							setState({ ...INITIAL, conn: "live", refused: error.message });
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
	}, [shown, view, queryClient, requestConfirm, attempt]);

	return { ...state, retry: () => setAttempt((n) => n + 1) };
}
