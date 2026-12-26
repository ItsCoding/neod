import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { boxInput, useBoxId } from "@/features/activity/box-context";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { shouldRetry, trpcCode } from "@/lib/errors";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";
import type { Unit } from "./history-chart";
import { type HistoryRange, historyWindow, type Span } from "./history-texts";

/** How the history is looked at. Kept above the parts of the tab, so that a switch of parts keeps it. */
export interface HistoryLook {
	range: HistoryRange;
	unit: Unit;
	/** Null: the whole range. */
	chosen: Span | null;
	/** When the range was last chosen: it ends here. */
	at: number;
	/** The users whose row is open. */
	open: ReadonlySet<string>;
}

export const FIRST_LOOK_AT_HISTORY: HistoryLook = {
	range: "24h",
	unit: "data",
	chosen: null,
	at: 0,
	open: new Set(),
};

/** A choice that is still being made (arrow keys) is not asked for. */
const SETTLE_MS = 250;

/**
 * Asked once for a range or a span: the past does not change, and every `processes.top` is written to the audit log. So
 * nothing is asked again on focus, on reconnect or on a timer.
 */
const ONCE = {
	staleTime: Number.POSITIVE_INFINITY,
	refetchOnWindowFocus: false,
	refetchOnReconnect: false,
} as const;

const retry = (failures: number, error: unknown) => {
	if (error instanceof ConfirmCancelledError) return false;
	// a newer request of this session (another window) took the place of this one
	if (trpcCode(error) === "CONFLICT") return failures < 2;
	return shouldRetry(failures, error);
};

/** `narrow`: the layout takes wide bars. */
export function useHistory(look: HistoryLook, narrow: boolean) {
	const host = useHostInfo();
	const timeZone = host.data?.timeZone;
	// the bars start at round times of the host: nothing is asked before its zone is known, or known to be unavailable
	const ready = !host.isPending;
	const window = historyWindow(look.range, narrow, look.at, timeZone);
	const confirmed = useRetryAfterConfirm();
	const box = useBoxId();
	// an old answer is shown while the new one is on its way, but never another computer's
	const before = <T>(
		data: T | undefined,
		query: { queryKey: readonly unknown[] } | undefined,
	): T | undefined => (query?.queryKey.at(-1) === box ? data : undefined);

	const [chosen, setChosen] = useState(look.chosen);
	useEffect(() => {
		if (!look.chosen) {
			setChosen(null);
			return;
		}
		const timer = setTimeout(() => setChosen(look.chosen), SETTLE_MS);
		return () => clearTimeout(timer);
	}, [look.chosen]);
	const { from, to } = chosen ?? window;

	// Each answer keeps what it was asked for: an old one, shown while the new one is on its way, keeps its own times.
	const timeline = useQuery({
		queryKey: [
			"processes",
			"timeline",
			window.from,
			window.to,
			window.step,
			box,
		],
		queryFn: async ({ signal }) => ({
			window,
			range: look.range,
			...(await confirmed(() =>
				trpcClient.processes.timeline.query(
					{ ...window, ...boxInput(box) },
					{ signal },
				),
			)),
		}),
		enabled: ready,
		placeholderData: before,
		retry,
		...ONCE,
	});
	const top = useQuery({
		queryKey: ["processes", "top", from, to, box],
		queryFn: async ({ signal }) => ({
			span: { from, to },
			// what neod keeps is counted back from the moment of the question
			askedAt: Date.now(),
			top: await confirmed(() =>
				// alone: seven days take a while, and nothing else is to wait for them
				trpcClient.processes.top.query(
					{ from, to, ...boxInput(box) },
					{ signal, context: { skipBatch: true } },
				),
			),
		}),
		enabled: ready,
		placeholderData: before,
		retry,
		...ONCE,
	});
	return { timeZone, window, timeline, top };
}
