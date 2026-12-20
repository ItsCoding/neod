import type { GatewayStatus } from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { SectionHead } from "@/components/ui/page-header";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";

/** True when this page was opened through the gateway's HTTPS address (the only place the lock can be pressed). */
export function onGatewayOrigin(status: GatewayStatus): boolean {
	return (
		status.panelUrl !== null &&
		status.panelUrl === window.location.origin &&
		window.location.protocol === "https:"
	);
}

/**
 * "Close the plain HTTP address". Shown only when the page itself came through the gateway over HTTPS and the
 * certificate is valid, so the owner cannot lock themselves out of an address that does not work. The server checks the
 * same things again.
 */
export function LockCard({ status }: { status: GatewayStatus }) {
	const retryAfterConfirm = useRetryAfterConfirm();
	const [confirming, setConfirming] = useState(false);
	const [done, setDone] = useState(false);

	if (status.locked) {
		return (
			<section aria-label="Plain HTTP address">
				<Banner kind="success" title="The plain HTTP address is closed">
					The panel answers on {status.panelUrl} and on this host through{" "}
					<code className="mono">ssh -L</code> only. To open the plain address
					again run <code className="mono">sudo neo gateway unlock</code> on the
					host.
				</Banner>
			</section>
		);
	}
	if (!onGatewayOrigin(status) || status.certificate.state !== "valid")
		return null;

	const lock = async () => {
		// A refusal reaches the confirm dialog, which stays open and shows it.
		await retryAfterConfirm(() => trpcClient.network.gateway.lock.mutate());
		setDone(true);
	};

	return (
		<section aria-label="Plain HTTP address">
			<SectionHead
				title="Close the plain HTTP address"
				desc="You are on the HTTPS address. Closing the plain address makes neod listen on this host only; everything else goes through Caddy."
				actions={
					<Button
						variant="danger"
						onClick={() => setConfirming(true)}
						disabled={done}
					>
						Close the plain address…
					</Button>
				}
			/>
			{done ? (
				<Banner kind="info" title="neod is restarting on the HTTPS address">
					This page reconnects in a few seconds.
				</Banner>
			) : null}
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title="Close the plain HTTP address?"
				danger
				confirmLabel="Close HTTP address"
				message={
					<>
						<p>
							neod restarts and listens on 127.0.0.1 only. The panel is then
							reachable through <b>{status.panelUrl}</b> and, from a computer,
							through an SSH tunnel:{" "}
							<code className="mono">
								ssh -L 8080:127.0.0.1:8080 &lt;host&gt;
							</code>
							. Use the same port number on both sides of the tunnel (8080
							unless you changed neod&apos;s port); the panel refuses sign-in
							through a tunnel that listens on another local port.
						</p>
						<p>
							If the HTTPS name ever stops working, run{" "}
							<code className="mono">sudo neo gateway unlock</code> on the host
							to open the plain address again.
						</p>
					</>
				}
				onConfirm={lock}
			/>
		</section>
	);
}
