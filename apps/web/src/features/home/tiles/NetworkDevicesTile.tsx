import {
	NetworkDevicesTileConfig,
	readTileConfig,
	type TileSize,
} from "@neo/shared";
import { StatusDot } from "@/components/ui/status-dot";
import { deviceHref } from "@/features/network/devices-model";
import { useLanTopology } from "@/features/network/queries";
import {
	More,
	RowLink,
	rowsBy,
	TileHead,
	TileLoading,
	TileNote,
} from "./parts";
import type { TileDef } from "./registry";
import { NetworkDevicesConfig } from "./sheets/NetworkDevicesConfig";
import { WakeAction } from "./WakeAction";

const ROWS = { "2x1": 3, "1x2": 8, "2x2": 10 } as const;

function NetworkDevicesBody({
	size,
	config,
}: {
	size: TileSize;
	config: unknown;
}) {
	const topology = useLanTopology();
	const chosen = readTileConfig(NetworkDevicesTileConfig, config)?.macs ?? [];
	if (topology.isError && !topology.data)
		return (
			<TileNote
				icon="wifi"
				title="Network devices"
				text="The devices could not be read."
				href="/network/devices"
				linkLabel="Open Devices"
			/>
		);
	if (!topology.data)
		return <TileLoading icon="wifi" title="Network devices" />;
	const all = topology.data.devices;
	const online = all.filter((d) => d.online).length;
	// the chosen devices in the order they were chosen; without a choice the pinned ones, the sleeping first
	const shownAll =
		chosen.length > 0
			? chosen.flatMap((mac) => all.filter((d) => d.mac === mac))
			: all
					.filter((d) => d.pinned)
					.sort(
						(a, b) =>
							Number(a.online) - Number(b.online) ||
							a.displayName.localeCompare(b.displayName),
					);
	const limit = rowsBy(size, ROWS);
	const shown = shownAll.slice(0, limit);
	return (
		<div className="hm-body">
			<TileHead
				icon="wifi"
				title="Network devices"
				aside={`${online} of ${all.length} online`}
			/>
			{shown.length === 0 ? (
				<p className="hm-empty">
					{chosen.length > 0
						? "The chosen devices are not on the network map."
						: "Pin a device in Network, or choose devices here with Change."}
				</p>
			) : (
				<ul className="hm-list hm-devs">
					{shown.map((d) => (
						<li key={d.mac}>
							<RowLink href={deviceHref(d.mac)}>
								<StatusDot kind={d.online ? "running" : "stopped"} />
								<span className="hm-rn">{d.displayName}</span>
								<span className="hm-rs">{d.online ? "Online" : "Off"}</span>
							</RowLink>
							<WakeAction device={d} />
						</li>
					))}
				</ul>
			)}
			<More count={shownAll.length - shown.length} />
		</div>
	);
}

export const networkDevicesTile: TileDef = {
	kind: "network-devices",
	title: "Network devices",
	blurb: "How many devices are online, and the ones you chose, with Wake.",
	icon: "wifi",
	sizes: ["1x2", "2x2", "2x1"],
	defaultSize: "1x2",
	feature: "activity",
	featureOff: "Needs the Network app, which is off on this host.",
	component: ({ size, config }) => (
		<NetworkDevicesBody size={size} config={config} />
	),
	open: () => "/network/devices",
	configure: NetworkDevicesConfig,
};
