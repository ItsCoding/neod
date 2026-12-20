import type { LanDevice, LanDeviceKind, LanTopology } from "@neo/shared";
import type { IconName } from "@/components/icons";
import { formatTime } from "@/lib/format";

// What the Devices table, the sidebar and the Overview's note line need from `lan.topology`, as plain functions.

export type Segment = "lan" | "neo" | "tailnet";
export const SEGMENTS: readonly Segment[] = ["lan", "neo", "tailnet"];
export const SEGMENT_LABEL: Record<Segment, string> = {
	lan: "LAN",
	neo: "neod inside",
	tailnet: "Tailnet",
};

export const KIND_LABEL: Record<LanDeviceKind, string> = {
	computer: "Computer",
	laptop: "Laptop",
	phone: "Phone",
	tablet: "Tablet",
	tv: "TV",
	console: "Console",
	printer: "Printer",
	nas: "NAS",
	router: "Router",
	iot: "IoT",
	other: "Other",
};

export const KIND_ICON: Record<LanDeviceKind, IconName> = {
	computer: "monitor",
	laptop: "monitor",
	phone: "smartphone",
	tablet: "smartphone",
	tv: "monitor",
	console: "zap",
	printer: "file-text",
	nas: "hard-drive",
	router: "network",
	iot: "cpu",
	other: "circle",
};

export type DeviceRow = {
	key: string;
	segment: Segment;
	name: string;
	maker: string | null;
	ip: string | null;
	mac: string | null;
	privateMac: boolean;
	/** Null where nothing says (a tailnet peer, a Docker network). */
	online: boolean | null;
	lastSeen: number | null;
	/** Where a click goes; null for a row without a page. */
	href: string | null;
	/** The LAN device behind the row (a bridged VM seen on the LAN has one). */
	device: LanDevice | null;
	/** A device the owner has not seen yet: the new-device filter shows these. */
	unknown: boolean;
	kind: LanDeviceKind | null;
	/** "Router", "Virtual machine", "Docker network": what a row is when the name does not say. */
	tag: string | null;
};

export const deviceHref = (mac: string) =>
	`/network/devices/${encodeURIComponent(mac)}`;

const lanRow = (d: LanDevice): DeviceRow => ({
	key: `device:${d.mac}`,
	segment: d.vm ? "neo" : "lan",
	name: d.displayName,
	maker: d.maker,
	ip: d.ipv4,
	mac: d.mac,
	privateMac: d.privateMac,
	online: d.online,
	lastSeen: d.lastSeen,
	href: deviceHref(d.mac),
	device: d,
	unknown: d.isNew,
	kind: d.kind,
	tag: d.isGateway ? "Router" : d.vm ? "Virtual machine" : null,
});

/** Every row of the three segments: LAN devices, what lives inside neo, the tailnet peers. */
export function rowsOf(topology: LanTopology): DeviceRow[] {
	const byMac = new Map(topology.devices.map((d) => [d.mac, d]));
	const rows: DeviceRow[] = [];
	const seen = new Set<string>();
	const vm = (
		v: LanTopology["inside"]["bridgedVms"][number],
		nat: boolean,
	): DeviceRow => {
		const mac = v.mac.toLowerCase();
		const device = byMac.get(mac) ?? null;
		return {
			key: `vm:${v.name}:${nat ? "nat" : "bridge"}`,
			segment: "neo",
			name: v.title,
			maker: null,
			ip: v.ip ?? device?.ipv4 ?? null,
			mac,
			privateMac: device?.privateMac ?? false,
			online: v.running,
			lastSeen: device?.lastSeen ?? null,
			href: device
				? deviceHref(mac)
				: `/machines/${encodeURIComponent(v.name)}`,
			device,
			unknown: false,
			kind: device?.kind ?? "computer",
			tag: nat ? "Virtual machine (NAT)" : "Virtual machine",
		};
	};
	for (const v of topology.inside.bridgedVms) {
		const row = vm(v, false);
		if (row.mac) seen.add(row.mac);
		rows.push(row);
	}
	for (const v of topology.inside.natVms) {
		const row = vm(v, true);
		if (row.mac) seen.add(row.mac);
		rows.push(row);
	}
	for (const n of topology.inside.docker) {
		rows.push({
			key: `docker:${n.network}`,
			segment: "neo",
			name: n.network,
			maker: null,
			ip: null,
			mac: null,
			privateMac: false,
			online: n.containers > 0 ? true : null,
			lastSeen: null,
			href: n.stack
				? `/docker/${encodeURIComponent(n.stack)}`
				: "/docker/networks",
			device: null,
			unknown: false,
			kind: null,
			tag: `Docker network · ${n.containers} ${n.containers === 1 ? "container" : "containers"}${n.lanBlocked ? " · no LAN" : ""}`,
		});
	}
	for (const d of topology.devices) {
		if (seen.has(d.mac)) continue;
		rows.push(lanRow(d));
	}
	for (const p of topology.tailnet) {
		rows.push({
			key: `peer:${p.name}`,
			segment: "tailnet",
			name: p.name,
			maker: null,
			ip: p.ips.find((ip) => !ip.includes(":")) ?? p.ips[0] ?? null,
			mac: null,
			privateMac: false,
			online: null,
			lastSeen: null,
			href: null,
			device: null,
			unknown: false,
			kind: null,
			tag: null,
		});
	}
	return rows;
}

const rank = (r: DeviceRow) => (r.online === true ? 0 : 1);

/** Online first, then by name. */
export function sortRows(rows: readonly DeviceRow[]): DeviceRow[] {
	return [...rows].sort(
		(a, b) =>
			rank(a) - rank(b) ||
			a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
			a.key.localeCompare(b.key),
	);
}

export type RowFilter = {
	segment: Segment | null;
	/** Only the devices nobody has looked at yet. */
	unknownOnly: boolean;
	/** Only the devices the owner pinned. */
	pinnedOnly?: boolean;
	query: string;
};

export function filterRows(
	rows: readonly DeviceRow[],
	filter: RowFilter,
): DeviceRow[] {
	const q = filter.query.trim().toLowerCase();
	return rows.filter((r) => {
		if (filter.segment && r.segment !== filter.segment) return false;
		if (filter.unknownOnly && !r.unknown) return false;
		if (filter.pinnedOnly && !r.device?.pinned) return false;
		if (q === "") return true;
		return [r.name, r.maker, r.ip, r.mac, r.tag]
			.filter((x): x is string => x !== null)
			.some((x) => x.toLowerCase().includes(q));
	});
}

export function segmentCounts(
	rows: readonly DeviceRow[],
): Record<Segment, number> {
	const counts: Record<Segment, number> = { lan: 0, neo: 0, tailnet: 0 };
	for (const r of rows) counts[r.segment] += 1;
	return counts;
}

/** The segment named by `?segment=`, or null for "all". */
export const segmentOf = (raw: unknown): Segment | null =>
	SEGMENTS.find((s) => s === raw) ?? null;

/** A time of day in the browser's zone, written the way its locale writes it (`lib/format`). */
export const clock = (ts: number): string => formatTime(ts);

/** `192.168.1.5`, or "asleep since 09:12" for a device that is off. */
export function wakeSub(d: LanDevice): string {
	if (d.online) return d.ipv4 ?? "Online";
	return d.lastSeen === null ? "asleep" : `asleep since ${clock(d.lastSeen)}`;
}
