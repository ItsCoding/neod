import clsx from "clsx";
import { Icon, type IconName } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Status, StatusDot } from "@/components/ui/status-dot";
import { StorageReachabilityRows } from "@/features/disk/storage/rows";
import { certificateLabel } from "@/features/settings/network/GatewayCard";
import {
	useGatewayStatus,
	useTailscaleStatus,
} from "@/features/settings/network/queries";
import { useFeatures } from "@/lib/features";
import { copyText } from "@/lib/hooks";
import { place } from "@/lib/words";
import type { Connection } from "../useHostMetrics";
import { useHomeData } from "./home-data";
import { TileHead } from "./parts";
import type { TileDef } from "./registry";

function Row({
	icon,
	title,
	sub,
	value,
	copy,
	href,
	tone,
	compact,
}: {
	icon: IconName;
	title: string;
	sub: string;
	value: string;
	/** Copyable; a plain value otherwise. */
	copy?: boolean;
	/** The value names a place: it is a link to it. */
	href?: string;
	tone?: "warn";
	/** A small tile: no second line. */
	compact?: boolean;
}) {
	return (
		<div className={clsx("hm-rc", compact && "is-compact")}>
			<Icon name={icon} />
			<div className="hm-rl">
				<b>{title}</b>
				{/* a small tile has no room for the second line; it stays for screen readers */}
				<span className={compact ? "sr-only" : undefined}>{sub}</span>
			</div>
			{copy ? (
				<button
					type="button"
					className="hm-rv is-copy"
					aria-label={`Copy ${title} address`}
					onClick={() => void copyText(value)}
				>
					<span className="hm-rvt">{value}</span>
					<Icon name="copy" size="sm" />
				</button>
			) : href ? (
				<NavLink
					href={href}
					className={tone === "warn" ? "hm-rv is-warn" : "hm-rv"}
				>
					{value}
				</NavLink>
			) : (
				<span className={tone === "warn" ? "hm-rv is-warn" : "hm-rv"}>
					{value}
				</span>
			)}
		</div>
	);
}

/**
 * How this host is reached. The LAN row is the address this browser uses; the Tailscale and gateway rows appear with their
 * features, and storage contributes its NAS row (`StorageReachabilityRows`). A small tile shows the values only.
 */
export function ReachabilityBody({
	conn,
	address,
	compact = false,
}: {
	conn: Connection;
	address: string;
	compact?: boolean;
}) {
	const features = useFeatures();
	const tailscaleOn = features?.includes("settings.network") ?? false;
	const gatewayOn = features?.includes("gateway") ?? false;
	const tailscale = useTailscaleStatus(tailscaleOn);
	const gateway = useGatewayStatus(gatewayOn);
	const ts = tailscale.data;
	const gw = gateway.data;
	const cert = gw?.configured ? certificateLabel(gw.certificate) : null;

	return (
		<div className="hm-body">
			<TileHead
				icon="network"
				title="Reachability"
				aside={
					conn === "live" ? (
						<span className="hm-ok">
							<StatusDot kind="running" />
							<span className="hm-okt">All reachable</span>
						</span>
					) : conn === "reconnecting" ? (
						<Status kind="warn">Unreachable</Status>
					) : undefined
				}
			/>
			<Row
				icon="network"
				title="LAN"
				sub="Address this browser uses"
				value={address}
				copy
				compact={compact}
			/>
			{tailscaleOn && ts ? (
				ts.backend === "running" && ts.ipv4 ? (
					<Row
						icon="shield"
						title="Tailscale"
						sub={ts.tailnet ? `Tailnet ${ts.tailnet}` : "Your tailnet"}
						value={ts.ipv4}
						copy
						compact={compact}
					/>
				) : (
					<Row
						icon="shield"
						title="Tailscale"
						sub={
							ts.installed
								? "Run sudo tailscale up on the host"
								: "Not installed"
						}
						value={ts.installed ? "Not connected" : "Not installed"}
						tone="warn"
						compact={compact}
					/>
				)
			) : null}
			{gatewayOn && gw ? (
				gw.configured && gw.panelUrl ? (
					<Row
						icon="globe"
						title="Gateway"
						sub={cert ? cert.text : "HTTPS"}
						value={gw.panelUrl}
						copy
						tone={cert?.kind === "running" ? undefined : "warn"}
						compact={compact}
					/>
				) : (
					<Row
						icon="globe"
						title="Gateway"
						sub="Names and certificate are not set up"
						value={`Set up in ${place("Settings", "Names & DNS")}`}
						href="/settings/names"
						tone="warn"
						compact={compact}
					/>
				)
			) : null}
			<StorageReachabilityRows
				render={(r) => <Row key={r.id} {...r} compact={compact} />}
			/>
		</div>
	);
}

function ReachabilityTileBody({ size }: { size: string }) {
	const { conn, address } = useHomeData();
	return (
		<ReachabilityBody conn={conn} address={address} compact={size === "1x1"} />
	);
}

export const reachabilityTile: TileDef = {
	kind: "reachability",
	title: "Reachability",
	blurb: "How this host is reached: LAN, Tailscale, gateway and NAS.",
	icon: "network",
	sizes: ["1x1", "2x1"],
	defaultSize: "1x1",
	component: ({ size }) => <ReachabilityTileBody size={size} />,
	open: () => "/settings/names",
	useOpen: () => {
		const features = useFeatures();
		// Without the gateway there is nothing to set up under Names & DNS: what this host has to show is Tailscale.
		return features?.includes("settings.network") &&
			!features.includes("gateway")
			? "/settings/tailscale"
			: "/settings/names";
	},
};
