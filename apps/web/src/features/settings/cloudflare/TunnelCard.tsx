import { type CloudflareStatus, CreateTunnelInput } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { Kv } from "@/components/ui/kv";
import { Status } from "@/components/ui/status-dot";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { formatDateTime } from "@/features/machines/format";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { CloudflaredLogsDialog } from "./CloudflaredLogsDialog";
import { refreshCloudflare } from "./queries";

const STATE = {
	healthy: { kind: "running", label: "Connected" },
	degraded: { kind: "warn", label: "Degraded" },
	down: { kind: "error", label: "Disconnected" },
	inactive: { kind: "stopped", label: "Not connected yet" },
} as const;

/**
 * The tunnel: state, connections, restart and logs. "Install or repair" is not here: the installer owns cloudflared,
 * so the card says to run `install.sh` again instead of offering a button that would need root.
 */
export function TunnelCard({
	status,
	timeZone,
}: {
	status: CloudflareStatus;
	timeZone?: string;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const [name, setName] = useState("neo-host");
	const [confirming, setConfirming] = useState(false);
	const [logs, setLogs] = useState(false);
	const [busy, setBusy] = useState<"create" | "restart">();
	const [error, setError] = useState<string>();

	const tunnel = status.tunnel;
	const nameOk = CreateTunnelInput.safeParse({ name }).success;
	const tokenOk = Boolean(status.token?.valid);

	const create = async () => {
		if (!nameOk) return;
		setBusy("create");
		setError(undefined);
		try {
			await retryAfterConfirm(() =>
				trpcClient.cloudflare.createTunnel.mutate({ name }),
			);
			await refreshCloudflare(queryClient);
			toast(`Tunnel ${name} created`, { kind: "success" });
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		} finally {
			setBusy(undefined);
		}
	};

	const restart = async () => {
		setBusy("restart");
		setError(undefined);
		// A refusal reaches the confirm dialog, which stays open and shows it.
		try {
			await trpcClient.cloudflare.restartTunnel.mutate();
			await refreshCloudflare(queryClient);
			toast("Tunnel restarted", { kind: "success" });
		} finally {
			setBusy(undefined);
		}
	};

	return (
		<section aria-label="Tunnel">
			<Card
				title="Tunnel"
				subtitle="cloudflared publishes your stacks to the internet without opening a port on your router."
				actions={
					tunnel ? (
						<>
							<Button size="sm" icon="file-text" onClick={() => setLogs(true)}>
								View logs
							</Button>
							<Button
								size="sm"
								icon="restart"
								loading={busy === "restart"}
								onClick={() => setConfirming(true)}
							>
								Restart tunnel
							</Button>
						</>
					) : null
				}
				footer={
					<span>
						The installer owns cloudflared. If the connector is missing or
						broken, run <code className="mono">install.sh</code> again; the
						tunnel and its hostnames are kept.
					</span>
				}
			>
				{tunnel ? (
					<div className="stack-16">
						<div className="row g8 wrap-f">
							<b className="t14">{STATE[tunnel.state].label}</b>
							<Status kind={STATE[tunnel.state].kind}>
								{tunnel.connections} connection
								{tunnel.connections === 1 ? "" : "s"}
							</Status>
						</div>
						<Kv
							compact
							items={[
								{ k: "Tunnel", value: tunnel.name, mono: true },
								{
									k: "Tunnel ID",
									value: tunnel.id,
									mono: true,
									copy: tunnel.id,
								},
								{
									k: "cloudflared",
									value: tunnel.version ?? "Not running",
									mono: true,
								},
								{
									k: "Connected since",
									value:
										tunnel.since === null
											? "—"
											: formatDateTime(tunnel.since, timeZone),
								},
							]}
						/>
					</div>
				) : (
					<div className="stack-16">
						<p className="dim">
							No tunnel yet. neod creates one in your Cloudflare account and
							starts cloudflared with its token.
						</p>
						{tokenOk ? (
							<div className="row g8 wrap-f">
								<Field label="Tunnel name" htmlFor="cf-tunnel-name">
									<Input
										id="cf-tunnel-name"
										mono
										value={name}
										invalid={!nameOk}
										onChange={(event) => setName(event.target.value)}
									/>
								</Field>
								<Button
									variant="primary"
									loading={busy === "create"}
									disabled={!nameOk}
									onClick={() => void create()}
								>
									Create tunnel
								</Button>
							</div>
						) : (
							<Banner kind="info" title="Add the API token first">
								The tunnel is created with the token below.
							</Banner>
						)}
					</div>
				)}
				{error ? (
					<p role="alert" className="text-sm text-bad mt12">
						{error}
					</p>
				) : null}
			</Card>
			<ConfirmDialog
				open={confirming}
				onOpenChange={setConfirming}
				title="Restart the tunnel?"
				confirmLabel="Restart tunnel"
				message="cloudflared reconnects to Cloudflare. Your public hostnames are unreachable for a few seconds; the LAN and Tailscale are not affected."
				onConfirm={restart}
			/>
			{logs ? <CloudflaredLogsDialog onClose={() => setLogs(false)} /> : null}
		</section>
	);
}
