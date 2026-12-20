import {
	MAX_TILE_DEVICES,
	NetworkDevicesTileConfig,
	readTileConfig,
} from "@neo/shared";
import { useState } from "react";
import { Checkbox } from "@/components/ui/fields";
import { useLanTopology } from "@/features/network/queries";
import type { ConfigSheet } from "../registry";
import { ConfigShell } from "./ConfigShell";

/** Which devices the Network devices tile lists with Wake: up to six, from the network map. */
export const NetworkDevicesConfig: ConfigSheet = ({
	config,
	onSave,
	onClose,
}) => {
	const topology = useLanTopology();
	const [chosen, setChosen] = useState<string[]>(
		() => readTileConfig(NetworkDevicesTileConfig, config)?.macs ?? [],
	);
	const devices = [...(topology.data?.devices ?? [])].sort((a, b) =>
		a.displayName.localeCompare(b.displayName),
	);
	const toggle = (mac: string, on: boolean) =>
		setChosen((now) =>
			on
				? [...now, mac].slice(0, MAX_TILE_DEVICES)
				: now.filter((m) => m !== mac),
		);
	return (
		<ConfigShell
			title="Network devices"
			subtitle={`Choose up to ${MAX_TILE_DEVICES} devices. None chosen shows the devices you pinned.`}
			icon="wifi"
			onSave={() => onSave({ macs: chosen })}
			onClose={onClose}
		>
			{topology.isPending ? (
				<p className="dim">Looking at the network…</p>
			) : devices.length === 0 ? (
				<p className="dim">neod has not seen a device yet.</p>
			) : (
				<fieldset className="hm-choices">
					<legend className="sr-only">Devices</legend>
					{devices.map((d) => (
						<Checkbox
							key={d.mac}
							label={d.displayName}
							desc={d.online ? "Online" : "Off"}
							checked={chosen.includes(d.mac)}
							disabled={
								!chosen.includes(d.mac) && chosen.length >= MAX_TILE_DEVICES
							}
							onChange={(e) => toggle(d.mac, e.target.checked)}
						/>
					))}
				</fieldset>
			)}
		</ConfigShell>
	);
};
