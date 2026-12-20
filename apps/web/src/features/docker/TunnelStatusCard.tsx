import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/ui/status-dot";
import { useTunnelStatus } from "@/features/docker/tunnel";

/** The state of the Cloudflare Tunnel with a link to its settings. Shared by the Publishing tab of a stack and of a machine. */
export function TunnelStatusCard() {
	const status = useTunnelStatus(true);
	const tunnel = status.data?.tunnel ?? null;
	return (
		<section className="card dkr-tunnel">
			<div className="dkr-tunnel-h">
				<span className="dkr-tunnel-ic">
					<Icon name="tunnel" size="lg" />
				</span>
				<div className="grow min0">
					<div className="dkr-tunnel-t">
						<b>Cloudflare Tunnel</b>
						<span
							className={`status status-${tunnel?.state === "healthy" ? "running" : tunnel ? "warn" : "stopped"}`}
						>
							<StatusDot
								kind={
									tunnel?.state === "healthy"
										? "running"
										: tunnel
											? "warn"
											: "stopped"
								}
							/>
							{tunnel
								? tunnel.state === "healthy"
									? "Connected"
									: tunnel.state
								: "Not set up"}
						</span>
					</div>
					{tunnel ? (
						<div className="dkr-tunnel-s mono">
							{tunnel.name} · {tunnel.connections} connection
							{tunnel.connections === 1 ? "" : "s"}
							{tunnel.version ? ` · ${tunnel.version}` : ""}
						</div>
					) : null}
				</div>
				<Button size="sm" iconRight="arrow-up-right" asChild>
					<NavLink href="/settings/cloudflare">Tunnel settings</NavLink>
				</Button>
			</div>
			<div className="dkr-tunnel-n">
				<Icon name="info" size="sm" />
				<span>
					Ingress rules are managed by neod. Adding an address below updates the
					tunnel and the DNS record for you.
				</span>
			</div>
		</section>
	);
}
