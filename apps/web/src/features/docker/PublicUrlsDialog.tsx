import type { PublicHostname, Stack } from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Empty } from "@/components/ui/empty";
import { Tile } from "@/components/ui/table";
import { stackHref } from "@/features/docker/format";
import { HostnameDialog } from "@/features/docker/HostnameDialog";
import {
	policyText,
	usePublicHostnames,
	useTunnelStatus,
} from "@/features/docker/tunnel";
import { HealthBadge } from "@/features/settings/cloudflare/HealthBadge";
import { copyText } from "@/lib/hooks";

/** The Public URLs dialog: every public name of every stack, and the stacks that are private. */
export function PublicUrlsDialog({
	open,
	onOpenChange,
	stacks,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	stacks: Stack[];
}) {
	const hostnames = usePublicHostnames(open);
	const status = useTunnelStatus(open);
	const [adding, setAdding] = useState(false);
	// This dialog is about stacks; the public names of machines are shown in their own Publishing tab.
	const list = (hostnames.data ?? []).filter(
		(h): h is PublicHostname & { stack: string } => h.stack !== null,
	);
	const privateStacks = stacks.filter((s) => s.publicHostnames.length === 0);
	const enabled = list.filter((h) => h.enabled).length;
	const subtitle = status.data?.tunnel
		? `Cloudflare Tunnel ${status.data.tunnel.name} · ${status.data.tunnel.state} · ${enabled} address${enabled === 1 ? "" : "es"}`
		: "Cloudflare Tunnel";
	return (
		<>
			<Dialog
				open={open}
				onOpenChange={onOpenChange}
				title="Public addresses"
				subtitle={subtitle}
				icon="tunnel"
				size="md"
				flush
				footer={
					<>
						<Button variant="ghost" icon="settings" asChild>
							<NavLink
								href="/settings/cloudflare"
								onFollow={() => onOpenChange(false)}
							>
								Tunnel settings
							</NavLink>
						</Button>
						<Button icon="plus" onClick={() => setAdding(true)}>
							Add address
						</Button>
						<Button variant="primary" onClick={() => onOpenChange(false)}>
							Done
						</Button>
					</>
				}
			>
				<div className="list">
					{list.length ? (
						list.map((h) => (
							<div
								key={h.id}
								className={`lrow dkr-purl${h.enabled ? "" : " is-off"}`}
							>
								<Tile icon={h.access.mode === "access" ? "shield" : "globe"} />
								<div className="name-2">
									<b className="mono">{h.hostname}</b>
									<span>
										{h.stack} · {policyText(h, status.data)}
										{h.enabled ? "" : " · disabled"}
									</span>
									<HealthBadge
										findings={status.data?.health?.findings}
										hostnameId={h.id}
									/>
								</div>
								<div className="row g4">
									<a
										className="btn btn-ghost btn-sm btn-icon"
										href={`https://${h.hostname}`}
										target="_blank"
										rel="noopener noreferrer"
										aria-label={`Open ${h.hostname}`}
									>
										<Icon name="external-link" />
									</a>
									<button
										type="button"
										className="btn btn-ghost btn-sm btn-icon"
										aria-label={`Copy ${h.hostname}`}
										onClick={() => void copyText(`https://${h.hostname}`)}
									>
										<Icon name="copy" />
									</button>
									<NavLink
										className="btn btn-ghost btn-sm btn-icon"
										href={stackHref(h.stack, "publishing")}
										aria-label={`Manage ${h.hostname}`}
										onFollow={() => onOpenChange(false)}
									>
										<Icon name="settings" />
									</NavLink>
								</div>
							</div>
						))
					) : (
						<Empty
							icon="tunnel"
							title="No public addresses yet"
							text="Publish a stack through the tunnel to reach it from anywhere."
						/>
					)}
				</div>
				{privateStacks.length ? (
					<div className="dkr-purl-lan">
						<b>Not published</b>
						<span>
							{privateStacks.map((s, i) => (
								<span key={s.name}>
									{i > 0 ? " · " : ""}
									<NavLink
										href={stackHref(s.name, "publishing")}
										onFollow={() => onOpenChange(false)}
									>
										{s.name}
									</NavLink>
								</span>
							))}{" "}
							are reachable on the LAN and Tailscale only.
						</span>
					</div>
				) : null}
			</Dialog>
			{adding ? (
				<HostnameDialog
					open
					onOpenChange={setAdding}
					stacks={stacks}
					zones={status.data?.zones ?? []}
				/>
			) : null}
		</>
	);
}
