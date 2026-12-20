import type { ProcessesEvent, ProcSort, ProcTopResult } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useVisible } from "@/features/activity/useVisible";
import { useConfirm } from "@/features/auth/ConfirmDialog";
import { isConfirmRequired, neoCode } from "@/lib/errors";
import { meQueryKey } from "@/lib/session";
import { trpcClient } from "@/lib/trpc";

export type ProcessesState = {
	/** `connecting` until the first message, `reconnecting` after the socket or the subscription dropped. */
	conn: "connecting" | "live" | "reconnecting";
	top: ProcTopResult | null;
	/** The helper failed once and this is the list before that. */
	stale: boolean;
	/** The helper cannot answer at all, with what to do about it. */
	unavailable: string | null;
	/** The server refused the subscription (too many open, sign-in not confirmed): final, with its own words; `retry` asks again. */
	refused: string | null;
};

const INITIAL: ProcessesState = {
	conn: "connecting",
	top: null,
	stale: false,
	unavailable: null,
	refused: null,
};
const RETRY_MS = 5000;

/**
 * The busiest processes, ranked by `sort`, while the component is mounted and the page is visible. The server leases each
 * subscription for five minutes and ends it with `lease-ended`; this asks again at once, so a tab that is open keeps its
 * list and a tab nobody looks at stops costing the host anything.
 */
export function useProcesses(
	sort: ProcSort,
): ProcessesState & { retry: () => void } {
	const queryClient = useQueryClient();
	const { requestConfirm } = useConfirm();
	const visible = useVisible();
	const [state, setState] = useState<ProcessesState>(INITIAL);
	// Bumped by `retry` after a refusal.
	const [attempt, setAttempt] = useState(0);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the trigger of "Try again", not a value the effect reads
	useEffect(() => {
		if (!visible) {
			setState(INITIAL);
			return;
		}
		setState(INITIAL);
		let subscription: { unsubscribe: () => void } | undefined;
		let retry: ReturnType<typeof setTimeout> | undefined;
		let closed = false;
		const subscribe = () => {
			subscription = trpcClient.processes.live.subscribe(
				{ sort, limit: 100 },
				{
					onData(event: ProcessesEvent) {
						if (event.kind === "lease-ended") {
							subscription?.unsubscribe();
							if (!closed) subscribe();
							return;
						}
						if (event.kind === "unavailable") {
							setState({
								conn: "live",
								top: null,
								stale: false,
								unavailable: event.message,
								refused: null,
							});
							return;
						}
						setState({
							conn: "live",
							top: event.top,
							stale: event.stale,
							unavailable: null,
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
	}, [sort, visible, queryClient, requestConfirm, attempt]);

	return { ...state, retry: () => setAttempt((n) => n + 1) };
}
