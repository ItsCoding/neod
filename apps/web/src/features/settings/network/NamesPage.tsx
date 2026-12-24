import { zoneOf } from "@neo/shared";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Skeleton } from "@/components/ui/empty";
import { SectionHead } from "@/components/ui/page-header";
import { RetryButton } from "@/components/ui/retry-button";
import { useFeatures } from "@/lib/features";
import { errorText } from "../format";
import { SettingsHead } from "../SettingsHead";
import { DnsModePanel } from "./DnsModePanel";
import { GatewayCard } from "./GatewayCard";
import { LanPanel } from "./LanPanel";
import { LockCard } from "./LockCard";
import { useDnsStatus, useGatewayStatus } from "./queries";
import { TailscaleSteps } from "./TailscaleSteps";
import "../settings.css";
import "./network.css";

/** The small "Try again" of an error banner: asks the query again and shows that it is asking. */
function TryAgain({
	query,
}: {
	query: { isFetching: boolean; refetch: () => unknown };
}) {
	return (
		<RetryButton
			loading={query.isFetching}
			onClick={() => void query.refetch()}
		/>
	);
}

/** Settings > Names & DNS: the gateway (names, token, certificate), the two DNS modes and the lock. */
export function NamesPage() {
	const features = useFeatures();
	const gatewayOn = features?.includes("gateway") ?? false;
	const lanOn = features?.includes("gateway.lan-dns") ?? false;
	const gateway = useGatewayStatus(gatewayOn);
	const dns = useDnsStatus(gatewayOn);

	const names = gateway.data?.names ?? null;
	const zone = names ? zoneOf(names) : null;
	const nothingAnswers =
		dns.data !== undefined &&
		names !== null &&
		!dns.data.tailscale.enabled &&
		!(lanOn && dns.data.lan.enabled);

	return (
		<div className="set">
			<SettingsHead current="names" />
			<div className="set-sections">
				{gatewayOn && gateway.isError ? (
					<Banner
						kind="error"
						title="Could not read the gateway"
						action={<TryAgain query={gateway} />}
					>
						{errorText(gateway.error)}
					</Banner>
				) : gatewayOn && gateway.isPending ? (
					<section aria-label="Gateway">
						<Skeleton kind="rows" lines={3} />
					</section>
				) : features !== undefined && !gatewayOn ? (
					<NeedsGateway />
				) : null}
				{gateway.data ? (
					<>
						<GatewayCard
							// A saved change to the names resets the form to what the server holds.
							key={`${gateway.data.names?.base}.${gateway.data.names?.sub}`}
							status={gateway.data}
						/>
						{zone && dns.data ? (
							<section aria-label="Private DNS">
								<SectionHead
									title="Private DNS"
									desc="Two small DNS servers answer every name under your zone. Turn on the ones your devices use."
								/>
								{nothingAnswers ? (
									<Banner kind="warn" title="No private DNS is answering">
										Turn on Tailscale mode or LAN mode. Otherwise private names
										do not resolve on any device.
									</Banner>
								) : null}
								<div className="set-gw-modes">
									<DnsModePanel
										mode="tailscale"
										title="Tailscale mode"
										desc="Devices on your tailnet, at home or away"
										icon="network"
										instance={dns.data.tailscale}
										zone={zone}
										panelLabel="Set up split DNS in Tailscale"
									>
										<TailscaleSteps
											ip={gateway.data.listen.tailscale}
											zone={zone}
										/>
									</DnsModePanel>
									{lanOn ? (
										<LanPanel
											status={dns.data}
											zone={zone}
											lanIp={gateway.data.listen.lan}
										/>
									) : null}
								</div>
								<HowItResolves zone={zone} lan={lanOn} />
							</section>
						) : null}
						<LockCard status={gateway.data} />
					</>
				) : null}
				{features ? (
					<p className="set-ts-names">
						The Tailscale connection and its routes are under{" "}
						<NavLink href="/settings/tailscale">Tailscale</NavLink>.
					</p>
				) : null}
			</div>
		</div>
	);
}

/**
 * What the gateway gives, shown but off while this neo has no gateway, so the page says what is missing and the Tailscale
 * page's line has a place to point at.
 */
function NeedsGateway() {
	return (
		<section aria-label="Names, certificate and DNS">
			<SectionHead
				title="Names, certificate and DNS"
				desc="Private names for your stacks and machines, their HTTPS certificate and the DNS that resolves them."
			/>
			<div className="card card-b set-needs-card" aria-disabled="true">
				<ul className="set-needs-list">
					{["Private names", "Certificate", "Private DNS"].map((what) => (
						<li key={what}>
							<b>{what}</b>
							<span className="dim">Needs the gateway</span>
						</li>
					))}
				</ul>
			</div>
		</section>
	);
}

function HowItResolves({ zone, lan }: { zone: string; lan: boolean }) {
	return (
		<div className="set-gw-how">
			<h4 className="set-sub">How it resolves</h4>
			<table className="set-gw-tbl">
				<thead>
					<tr>
						<th>Device</th>
						<th>Path</th>
						<th>Answer</th>
					</tr>
				</thead>
				<tbody>
					<tr>
						<td>On your tailnet</td>
						<td>Tailscale split DNS sends {zone} to this host</td>
						<td className="mono">Tailscale address</td>
					</tr>
					{lan ? (
						<tr>
							<td>On your LAN</td>
							<td>Your router forwards {zone} to this host</td>
							<td className="mono">LAN address</td>
						</tr>
					) : null}
					<tr>
						<td>Anywhere else</td>
						<td className="dim">
							Not resolved. Private names are not in public DNS.
						</td>
						<td className="dim">none</td>
					</tr>
				</tbody>
			</table>
		</div>
	);
}
