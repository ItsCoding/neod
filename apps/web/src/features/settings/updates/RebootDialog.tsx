import { kernelHoldText } from "@neo/shared";
import { useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { useAptStatus, useRebootImpact } from "./queries";

const reloadPage = () => window.location.reload();

/** How often the overlay asks the host whether it is back. */
export const HEALTH_POLL_MS = 2000;
/** After this long without an answer the overlay says what to check. */
export const HINT_AFTER_MS = 5 * 60_000;

/**
 * Covers the whole page while the host reboots (P-33): neo is not reachable, so nothing on screen would work. It asks `/healthz`
 * every 2 s; once the host has gone away and answers again the page is reloaded (the sign-in survives a reboot). After five
 * minutes it says what to check. It never closes by itself: the reload ends it.
 */
export function RebootOverlay({
	reload = reloadPage,
}: {
	reload?: () => void;
}) {
	const [slow, setSlow] = useState(false);
	useEffect(() => {
		// The host answers for a moment after the reboot was asked: only an answer after it has been away means "back".
		let wentDown = false;
		let done = false;
		const ask = async () => {
			try {
				const answer = await fetch("/healthz", { cache: "no-store" });
				if (!answer.ok) wentDown = true;
				else if (wentDown && !done) {
					done = true;
					reload();
				}
			} catch {
				wentDown = true;
			}
		};
		const poll = setInterval(() => void ask(), HEALTH_POLL_MS);
		const hint = setTimeout(() => setSlow(true), HINT_AFTER_MS);
		return () => {
			clearInterval(poll);
			clearTimeout(hint);
		};
	}, [reload]);
	return (
		<div
			role="alertdialog"
			aria-modal="true"
			aria-label="Rebooting the host"
			style={{
				position: "fixed",
				inset: 0,
				zIndex: 1000,
				display: "grid",
				placeItems: "center",
				background: "var(--bg)",
				padding: 24,
				textAlign: "center",
			}}
		>
			<div className="stack-16" style={{ maxWidth: 420 }}>
				<div>
					<Icon name="loader" size="xl" spin />
				</div>
				<h2>Rebooting the host</h2>
				<p className="dim" role="status">
					neod is unreachable for a few minutes. This page reloads by itself
					when the host answers again.
				</p>
				{slow ? (
					<Banner kind="warn" title="This is taking longer than usual">
						Check that the host has power and is connected to the network. If it
						started but neod does not answer, open a terminal on the host and
						run <span className="mono">systemctl status neo</span>.
					</Banner>
				) : null}
			</div>
		</div>
	);
}

/** The typed confirmation of a host reboot: says what stops and what comes back. It stays open when the reboot is refused. */
export function RebootDialog({ onClose }: { onClose: () => void }) {
	const retryAfterConfirm = useRetryAfterConfirm();
	const impact = useRebootImpact(true).data;
	// what is in /boot decides what the question says: the button waits until it is known
	const status = useAptStatus();
	const hold = status.data?.kernelHold ?? null;
	const incomplete = hold?.why === "incomplete";
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [rebooting, setRebooting] = useState(false);

	async function reboot() {
		setBusy(true);
		setError(undefined);
		try {
			await retryAfterConfirm(() =>
				trpcClient.updates.apt.reboot.mutate({ confirm: "reboot" }),
			);
			// the overlay takes the page over and ends with the reload
			setRebooting(true);
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	}

	if (rebooting) return <RebootOverlay />;
	const machines = impact?.machines ?? [];
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={
				incomplete
					? `Reboot although kernel ${hold.newest} would not start?`
					: "Reboot the host?"
			}
			subtitle="neod is unreachable until it is back, usually a few minutes."
			icon="alert-triangle"
			tone="bad"
			size="sm"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant="danger"
						solid
						icon="power"
						loading={busy}
						disabled={busy || status.isPending || typed.trim() !== "reboot"}
						onClick={() => void reboot()}
					>
						Reboot now
					</Button>
				</>
			}
		>
			<div className="stack-16">
				{hold ? (
					<Banner
						kind={incomplete ? "error" : "warn"}
						title={kernelHoldText(hold).title}
					>
						{kernelHoldText(hold).detail}
					</Banner>
				) : null}
				<ul className="upd-list">
					<li>
						{machines.length > 0
							? `Running machines are shut down: ${machines.join(", ")}.`
							: "No machine is running."}
					</li>
					<li>
						{impact && impact.containers > 0
							? `${impact.containers} running container${impact.containers === 1 ? "" : "s"} stop.`
							: "No container is running."}
					</li>
					<li>
						Machines and stacks that start with the host come back by
						themselves; the others stay off until you start them.
					</li>
					<li>Terminal sessions are closed.</li>
					{(impact?.notes ?? []).map((note) => (
						<li key={note}>{note}.</li>
					))}
				</ul>
				<Field label="Type reboot to confirm" htmlFor="upd-reboot-confirm">
					<Input
						id="upd-reboot-confirm"
						value={typed}
						autoComplete="off"
						onChange={(event) => setTyped(event.target.value)}
					/>
				</Field>
				{error ? (
					<Banner kind="error" title="The reboot did not start">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
