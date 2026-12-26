import type { ProcessesEvent, ProcTopResult } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useVisible } from "@/features/activity/useVisible";
import { isConfirmRequired, neoCode } from "@/lib/errors";
import { meQueryKey } from "@/lib/session";
import { useSharedSubscription } from "@/lib/shared-subscription";
import { trpcClient } from "@/lib/trpc";

export type TopProcessesState = {
	conn: "connecting" | "live" | "reconnecting";
	top: ProcTopResult | null;
	/** The list needs a signed-in session (a fresh confirmation); the tile offers it, it never opens the dialog by itself. */
	needsConfirm: boolean;
	/** The helper or the server cannot give the list, with a line that says why. */
	unavailable: string | null;
};

const INITIAL: TopProcessesState = {
	conn: "connecting",
	top: null,
	needsConfirm: false,
	unavailable: null,
};
const RETRY_MS = 5000;
/** A list the server refused for now ("too many lists are open") is asked for again after this long. */
const RETRY_UNAVAILABLE_MS = 30_000;

/**
 * The busiest processes by CPU for the Top processes tile: `processes.live`, one subscription however many tiles show it (the
 * server caps the lists per session, and each one is audited). Unlike the Processes tab it never opens the confirmation dialog by
 * itself: an Overview that asked for a password on load would be a trap. `epoch` starts a new subscription after the owner
 * confirmed from the tile.
 */
export function useTopProcesses(
	enabled: boolean,
	epoch: number,
): TopProcessesState {
	const queryClient = useQueryClient();
	const visible = useVisible();
	return useSharedSubscription<TopProcessesState>(
		enabled && visible ? `home.processes.live:${epoch}` : null,
		(set, refused) => {
			let subscription: { unsubscribe: () => void } | undefined;
			let retry: ReturnType<typeof setTimeout> | undefined;
			let closed = false;
			const subscribe = () => {
				subscription = trpcClient.processes.live.subscribe(
					{ sort: "cpu", limit: 12 },
					{
						onData(event: ProcessesEvent) {
							if (event.kind === "lease-ended") {
								// the server leases a list for five minutes: ask again at once
								subscription?.unsubscribe();
								if (!closed) subscribe();
								return;
							}
							if (event.kind === "unavailable") {
								set({ ...INITIAL, conn: "live", unavailable: event.message });
								return;
							}
							set({ ...INITIAL, conn: "live", top: event.top });
						},
						onConnectionStateChange({ state }) {
							if (state === "connecting")
								set((s) =>
									s.conn === "live" ? { ...s, conn: "reconnecting" } : s,
								);
						},
						onError(error: unknown) {
							if (neoCode(error) === "UNAUTHENTICATED") {
								void queryClient.invalidateQueries({ queryKey: meQueryKey });
								return;
							}
							if (isConfirmRequired(error)) {
								set({ ...INITIAL, conn: "live", needsConfirm: true });
								return;
							}
							const code = neoCode(error);
							if (
								error instanceof Error &&
								(code === "UNAVAILABLE" ||
									code === "FORBIDDEN" ||
									code === "NOT_FOUND")
							) {
								set({ ...INITIAL, conn: "live", unavailable: error.message });
								if (code === "FORBIDDEN") refused();
								// UNAVAILABLE is the server's limit of open lists (or a feature that came back): it passes, so ask again
								// later; NOT_FOUND stays, and FORBIDDEN until this network may do more
								if (code === "UNAVAILABLE" && !closed)
									retry = setTimeout(subscribe, RETRY_UNAVAILABLE_MS);
								return;
							}
							set((s) => ({ ...s, conn: "reconnecting" }));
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
		},
		INITIAL,
	);
}
