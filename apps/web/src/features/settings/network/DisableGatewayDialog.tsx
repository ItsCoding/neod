import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { gatewayKey } from "./queries";

/**
 * Turning the gateway off: the names go and Caddy stops serving the HTTPS names. The token stays. The owner types the
 * panel's host name to confirm. Needs a signed-in session (the server asks for it).
 */
export function DisableGatewayDialog({
	panelHost,
	open,
	onOpenChange,
}: {
	/** The host name of the panel, typed to confirm (for example neo.lab.example.org). */
	panelHost: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const confirmed = panelHost !== "" && typed.trim() === panelHost;

	const turnOff = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await retryAfterConfirm(() =>
				trpcClient.network.gateway.disable.mutate(),
			);
			await queryClient.invalidateQueries({ queryKey: gatewayKey });
			toast("Gateway turned off", { kind: "success" });
			setTyped("");
			onOpenChange(false);
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (busy) return;
				onOpenChange(next);
			}}
			title="Turn the gateway off?"
			icon="shield"
			tone="bad"
			size="sm"
			persistent={busy}
			footer={
				<>
					<Button disabled={busy} onClick={() => onOpenChange(false)}>
						Cancel
					</Button>
					<Button
						variant="danger"
						solid
						disabled={!confirmed || busy}
						loading={busy}
						onClick={() => void turnOff()}
					>
						Turn the gateway off
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
					The panel becomes reachable only as the server's plain address. The
					internal names and their certificate are removed from the gateway, and
					anything served through its HTTPS names stops, including the Desktop
					view's service windows. Public addresses served through the Cloudflare
					Tunnel (published stacks and machines, the webhook address of git
					stacks, the panel's public address) stop too until the gateway is set
					up again. The Cloudflare token is kept, so the gateway can be set up
					again with the names only.
				</p>
				<div className="field">
					<label className="label" htmlFor="gateway-off-confirm">
						Type <code className="m">{panelHost}</code> to confirm
					</label>
					<input
						id="gateway-off-confirm"
						className="control mono"
						autoComplete="off"
						spellCheck={false}
						placeholder={panelHost}
						value={typed}
						onChange={(e) => setTyped(e.target.value)}
					/>
				</div>
				{error ? (
					<Banner kind="error" title="The gateway is still on">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
