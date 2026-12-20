import type { FlowRow, LanDevice } from "@neo/shared";

export type Talker = {
	/** The device's address as the flows know it. */
	ip: string;
	/** Its name on the network map, else the name the flows found, else the address. */
	name: string;
	/** The map's address of the device when it is on the map (its page), else null. */
	mac: string | null;
	bytesIn: number;
	bytesOut: number;
};

const DEVICE_SCOPES = new Set(["lan", "tailscale"]);

/**
 * The devices that moved the most through neo, from the flow rows of a range: only peers on the LAN or the tailnet are devices
 * (the internet is a destination, not a device), added up by address and named from the network map where it knows the address.
 */
export function topTalkers(
	rows: readonly FlowRow[],
	devices: readonly LanDevice[],
): Talker[] {
	const byIp = new Map<string, Talker>();
	for (const row of rows) {
		if (!DEVICE_SCOPES.has(row.scope)) continue;
		let t = byIp.get(row.peerIp);
		if (!t) {
			const device = devices.find(
				(d) => d.ipv4 === row.peerIp || d.ipv6.includes(row.peerIp),
			);
			t = {
				ip: row.peerIp,
				name: device?.displayName || row.peerName || row.peerIp,
				mac: device?.mac ?? null,
				bytesIn: 0,
				bytesOut: 0,
			};
			byIp.set(row.peerIp, t);
		}
		t.bytesIn += row.bytesIn;
		t.bytesOut += row.bytesOut;
	}
	return [...byIp.values()].sort(
		(a, b) =>
			b.bytesIn + b.bytesOut - (a.bytesIn + a.bytesOut) ||
			a.name.localeCompare(b.name),
	);
}

/** The interfaces of a host sample worth showing: loopback is not traffic with the world. */
export function realInterfaces<T extends { iface: string }>(
	list: readonly T[],
): T[] {
	return list.filter((n) => n.iface !== "lo");
}
