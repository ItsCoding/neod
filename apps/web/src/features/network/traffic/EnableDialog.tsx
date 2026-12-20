import type { ReactNode } from "react";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { useRefreshNetflows } from "./queries";

type Change = {
	title: string;
	subtitle?: string;
	icon: "power" | "trash" | "refresh";
	confirm: string;
	danger?: boolean;
	body: ReactNode;
	run: () => Promise<unknown>;
	done: string;
	/** What the dialog says while the call runs (it can take a few seconds). */
	busyText: string;
};

/**
 * One change to the capture: it asks to be confirmed. The call runs through `useRetryAfterConfirm`, so a server that asks for the
 * password and code (the critical step) gets the confirm dialog, and the change goes on after it.
 */
function ChangeDialog({
	change,
	onClose,
}: {
	change: Change;
	onClose: () => void;
}) {
	const toast = useToast();
	const refresh = useRefreshNetflows();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const submit = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await retryAfterConfirm(change.run);
			await refresh();
			toast(change.done, { kind: "success" });
			onClose();
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
			setBusy(false);
		}
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={change.title}
			subtitle={change.subtitle}
			icon={change.icon}
			tone={change.danger ? "bad" : undefined}
			size="md"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant={change.danger ? "danger" : "primary"}
						solid={change.danger}
						loading={busy}
						disabled={busy}
						onClick={() => void submit()}
					>
						{change.confirm}
					</Button>
				</>
			}
		>
			<div className="nf-enable stack-12">
				{change.body}
				{busy ? (
					<div role="status">
						<Progress indeterminate thin label={change.busyText} />
					</div>
				) : null}
				{error ? <Banner kind="error">{error}</Banner> : null}
			</div>
		</Dialog>
	);
}

/** "Turn on": what the capture reads, what it keeps, and the 24 hours of learning. */
export function EnableDialog({ onClose }: { onClose: () => void }) {
	return (
		<ChangeDialog
			onClose={onClose}
			change={{
				title: "Turn on network flows",
				subtitle: "Confirm to turn it on.",
				icon: "power",
				confirm: "Turn on",
				done: "Network flows are on",
				busyText: "Starting the capture units…",
				run: () => trpcClient.netflows.setEnabled.mutate({ enabled: true }),
				body: (
					<>
						<p>
							neod starts three small capture units. They read connection events
							and, from DNS answers and TLS handshakes, the names of the
							destinations. No page content is captured.
						</p>
						<ul>
							<li>
								The first 24 hours are for learning: no "new" badges and no
								alerts.
							</li>
							<li>
								Detail is kept 7 days, daily totals 90 days. History stays on
								this host.
							</li>
							<li>
								To name destinations, neod asks your DNS server for the reverse
								name of addresses your devices connect to (never of who connects
								in). Once a month, and at once if there is no list yet, it
								downloads the DB-IP location lists from db-ip.com.
							</li>
						</ul>
					</>
				),
			}}
		/>
	);
}

export function DisableDialog({ onClose }: { onClose: () => void }) {
	return (
		<ChangeDialog
			onClose={onClose}
			change={{
				title: "Turn off network flows",
				subtitle: "Confirm to turn it off.",
				icon: "power",
				confirm: "Turn off",
				done: "Network flows are off",
				busyText: "Stopping the capture units…",
				run: () => trpcClient.netflows.setEnabled.mutate({ enabled: false }),
				body: (
					<p>
						The capture units stop. The history stays until it ages out, or
						until you delete it.
					</p>
				),
			}}
		/>
	);
}

export function DeleteHistoryDialog({ onClose }: { onClose: () => void }) {
	return (
		<ChangeDialog
			onClose={onClose}
			change={{
				title: "Delete flow history",
				subtitle: "Confirm to delete it.",
				icon: "trash",
				confirm: "Delete history",
				danger: true,
				done: "Flow history deleted",
				busyText: "Deleting the history…",
				run: () => trpcClient.netflows.deleteHistory.mutate(),
				body: (
					<p>
						This removes the buckets, the daily totals and what neod has seen so
						far. Your "Tell me" switches stay, and the next connections start a
						new history. Copies of the database made before updates keep the
						history until they are replaced.
					</p>
				),
			}}
		/>
	);
}
