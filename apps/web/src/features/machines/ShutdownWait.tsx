import type { Machine, PowerAction } from "@neo/shared";
import { useCallback, useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { opLabel } from "@/features/machines/format";

/** How long a graceful shutdown may take before the page offers Force off. */
export const SHUTDOWN_NOTICE_MS = 60_000;

/**
 * True once a graceful shutdown has been pending for `SHUTDOWN_NOTICE_MS`; `keepWaiting` hides the notice and asks
 * again after another `SHUTDOWN_NOTICE_MS`. The clock starts when this page first sees the shutdown pending.
 */
export function useShutdownOverdue(pending: boolean): {
	overdue: boolean;
	keepWaiting: () => void;
} {
	const [overdue, setOverdue] = useState(false);
	// Bumped by "Keep waiting" so the timer starts over.
	const [round, setRound] = useState(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `round` only restarts the timer
	useEffect(() => {
		setOverdue(false);
		if (!pending) return;
		const timer = setTimeout(() => setOverdue(true), SHUTDOWN_NOTICE_MS);
		return () => clearTimeout(timer);
	}, [pending, round]);
	const keepWaiting = useCallback(() => setRound((n) => n + 1), []);
	return { overdue: pending && overdue, keepWaiting };
}

/**
 * What stands in the place of a machine's power buttons while an operation runs. For a graceful shutdown the guest
 * ignores, the spinner turns into a notice with Force off (the usual confirmation) and Keep waiting.
 */
export function PendingOp<M extends Pick<Machine, "name" | "busy">>({
	machine,
	request,
	size,
	plain = false,
}: {
	machine: M;
	request: (machine: M, action: PowerAction) => void;
	size?: "sm";
	/** The spinner as a line of text (table rows) instead of a disabled button. */
	plain?: boolean;
}) {
	const busy = machine.busy;
	const { overdue, keepWaiting } = useShutdownOverdue(busy?.op === "shutdown");
	if (!busy) return null;
	if (!overdue) {
		return plain ? (
			<span className="status">
				<Icon name="loader" size="sm" spin />
				{opLabel(busy.op)}…
			</span>
		) : (
			<Button size={size} loading disabled>
				{opLabel(busy.op)}…
			</Button>
		);
	}
	return (
		<div className="mch-shutdown-notice" role="status">
			<span>{machine.name} did not shut down.</span>
			<span className="mch-shutdown-acts">
				<Button
					size="sm"
					variant="danger"
					solid
					onClick={() => request(machine, "forceOff")}
				>
					Force off
				</Button>
				<Button size="sm" variant="ghost" onClick={keepWaiting}>
					Keep waiting
				</Button>
			</span>
		</div>
	);
}
