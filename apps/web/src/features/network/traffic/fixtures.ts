import type {
	FlowDiagramLink,
	FlowDiagramNode,
	FlowGlobeArc,
	FlowGlobePoint,
	FlowLive,
	FlowQueryResult,
	FlowRow,
	NetflowsStatus,
	NewDestination,
} from "@neo/shared";

// Fixtures of the Network tab's tests: a status, rows and the query result the server builds from them.

export const NOW = Date.UTC(2026, 10, 23, 14, 3, 12);
const MIN = 60_000;
const HOUR = 60 * MIN;

export function status(over: Partial<NetflowsStatus> = {}): NetflowsStatus {
	return {
		enabled: true,
		learningUntil: null,
		sources: { ct: "connected", ctdump: "connected", pcap: "connected" },
		prereq: {
			brNetfilter: true,
			acct: true,
			timestamp: true,
			packages: true,
			units: true,
		},
		geoip: {
			country: "ready",
			asn: { state: "ready", builtAt: NOW - 5 * 86_400_000 },
		},
		lastLossy: [],
		counters: { parseErrors: 0, dropped: 0, unmatchedDns: 0 },
		...over,
	};
}

export function row(over: Partial<FlowRow> = {}): FlowRow {
	return {
		owner: "stack:immich",
		ownerLabel: "immich",
		ownerKind: "stack",
		direction: "out",
		peerIp: "140.82.121.4",
		peerName: "api.github.com",
		nameSource: "dns",
		port: 443,
		proto: "tcp",
		scope: "internet",
		bytesIn: 38_000_000,
		bytesOut: 4_200_000,
		connections: 120,
		firstSeen: NOW - 3 * 86_400_000,
		lastSeen: NOW - 2 * MIN,
		isNew: false,
		country: "US",
		asOrg: "GitHub, Inc.",
		lossy: false,
		...over,
	};
}

export const ROWS: FlowRow[] = [
	row(),
	row({
		peerIp: "104.18.20.10",
		peerName: "cdn.example.net",
		bytesIn: 120_000_000,
		bytesOut: 900_000,
		connections: 40,
		country: "US",
		asOrg: "Cloudflare, Inc.",
		isNew: true,
		firstSeen: NOW - 3 * HOUR,
		lastSeen: NOW - 30_000,
	}),
	row({
		owner: "stack:jellyfin",
		ownerLabel: "jellyfin",
		peerIp: "151.101.1.140",
		peerName: "image.tmdb.org",
		bytesIn: 9_500_000,
		bytesOut: 300_000,
		connections: 12,
		country: "DE",
		asOrg: "Fastly",
		nameSource: "tls",
		lastSeen: NOW - 40 * MIN,
	}),
	row({
		owner: "unit:caddy",
		ownerLabel: "caddy",
		ownerKind: "unit",
		direction: "in",
		peerIp: "192.168.1.23",
		peerName: "macbook.lan",
		nameSource: "local",
		port: 443,
		scope: "lan",
		bytesIn: 960_000,
		bytesOut: 48_000_000,
		connections: 1300,
		country: undefined,
		asOrg: undefined,
	}),
	row({
		owner: "vm:dev-host",
		ownerLabel: "dev-host",
		ownerKind: "vm",
		direction: "out",
		peerIp: "100.101.102.103",
		peerName: "pixel.example-tailnet.ts.net",
		nameSource: "tailscale",
		port: 22,
		scope: "tailscale",
		bytesIn: 3_500_000,
		bytesOut: 1_200_000,
		connections: 6,
		country: undefined,
		asOrg: undefined,
	}),
	row({
		owner: "stack:immich",
		ownerLabel: "immich",
		direction: "in",
		peerIp: "",
		peerName: "photos.example.net",
		nameSource: "local",
		port: 443,
		scope: "tunnel",
		bytesIn: 4_400_000,
		bytesOut: 220_000_000,
		connections: 3100,
		country: undefined,
		asOrg: undefined,
	}),
];

export function point(over: Partial<FlowGlobePoint> = {}): FlowGlobePoint {
	return {
		id: "140.82.121.4",
		label: "api.github.com",
		nameSource: "dns",
		ip: "140.82.121.4",
		port: 443,
		country: "US",
		asOrg: "GitHub, Inc.",
		lat: 37.8,
		lon: -122.4,
		scope: "internet",
		owners: ["stack:immich"],
		bytesIn: 38_000_000,
		bytesOut: 4_200_000,
		isNew: false,
		...over,
	};
}

export const POINTS: FlowGlobePoint[] = [
	point(),
	point({
		id: "104.18.20.10",
		label: "cdn.example.net",
		ip: "104.18.20.10",
		asOrg: "Cloudflare, Inc.",
		lat: 51.5,
		lon: -0.1,
		bytesIn: 120_000_000,
		bytesOut: 900_000,
		isNew: true,
	}),
	point({
		id: "151.101.1.140",
		label: "image.tmdb.org",
		nameSource: "tls",
		ip: "151.101.1.140",
		country: "DE",
		asOrg: "Fastly",
		lat: 52.5,
		lon: 13.4,
		owners: ["stack:jellyfin"],
		bytesIn: 9_500_000,
		bytesOut: 300_000,
	}),
	point({
		id: "203.0.113.9",
		label: "203.0.113.9",
		nameSource: "ip",
		ip: "203.0.113.9",
		country: null,
		asOrg: null,
		lat: null,
		lon: null,
		bytesIn: 1000,
		bytesOut: 10,
	}),
];

export const ARCS: FlowGlobeArc[] = [
	{ point: "140.82.121.4", direction: "out", bytes: 42_200_000 },
	{ point: "104.18.20.10", direction: "out", bytes: 120_900_000 },
	{ point: "151.101.1.140", direction: "out", bytes: 9_800_000 },
	{ point: "203.0.113.9", direction: "out", bytes: 1010 },
];

export const DIAGRAM_NODES: FlowDiagramNode[] = [
	{
		id: "source:lan",
		label: "LAN",
		column: "source",
		kind: "lan",
		bytes: 49_000_000,
	},
	{
		id: "source:tunnel",
		label: "Tunnel",
		column: "source",
		kind: "tunnel",
		bytes: 224_000_000,
	},
	{
		id: "owner:stack:immich",
		label: "immich",
		column: "owner",
		kind: "owner",
		owner: "stack:immich",
		bytes: 400_000_000,
	},
	{
		id: "owner:stack:jellyfin",
		label: "jellyfin",
		column: "owner",
		kind: "owner",
		owner: "stack:jellyfin",
		bytes: 9_800_000,
	},
	{
		id: "owner:unit:caddy",
		label: "caddy",
		column: "owner",
		kind: "owner",
		owner: "unit:caddy",
		bytes: 49_000_000,
	},
	{
		id: "group:internet:GitHub, Inc.",
		label: "GitHub, Inc.",
		by: "asOrg",
		column: "group",
		kind: "internet",
		bytes: 42_200_000,
	},
	{
		id: "group:internet:Cloudflare, Inc.",
		label: "Cloudflare, Inc.",
		by: "asOrg",
		column: "group",
		kind: "internet",
		bytes: 120_900_000,
	},
	{
		id: "group:internet:Fastly",
		label: "Fastly",
		by: "asOrg",
		column: "group",
		kind: "internet",
		bytes: 9_800_000,
	},
];

export const DIAGRAM_LINKS: FlowDiagramLink[] = [
	{ source: "source:lan", target: "owner:unit:caddy", bytes: 49_000_000 },
	{ source: "source:tunnel", target: "owner:stack:immich", bytes: 224_000_000 },
	{
		source: "owner:stack:immich",
		target: "group:internet:GitHub, Inc.",
		bytes: 42_200_000,
	},
	{
		source: "owner:stack:immich",
		target: "group:internet:Cloudflare, Inc.",
		bytes: 120_900_000,
	},
	{
		source: "owner:stack:jellyfin",
		target: "group:internet:Fastly",
		bytes: 9_800_000,
	},
];

export function result(over: Partial<FlowQueryResult> = {}): FlowQueryResult {
	return {
		rows: ROWS,
		total: ROWS.length,
		kpis: {
			bytesIn: ROWS.reduce((n, r) => n + r.bytesIn, 0),
			bytesOut: ROWS.reduce((n, r) => n + r.bytesOut, 0),
			destinations: 5,
			newToday: 1,
			lossyWindows: 0,
		},
		globe: { points: POINTS, arcs: ARCS },
		diagram: { nodes: DIAGRAM_NODES, links: DIAGRAM_LINKS },
		capped: false,
		...over,
	};
}

export const NEW_DESTINATIONS: NewDestination[] = [
	{
		owner: "stack:immich",
		ownerLabel: "immich",
		key: "cdn.example.net",
		basis: "name",
		firstSeen: NOW - 3 * HOUR,
		dismissed: false,
	},
];

export function live(over: Partial<FlowLive> = {}): FlowLive {
	return {
		at: NOW,
		ticker: [
			{
				ts: NOW - 2000,
				event: "NEW",
				owner: "stack:immich",
				ownerLabel: "immich",
				direction: "out",
				peerIp: "140.82.121.4",
				peerName: "api.github.com",
				port: 443,
				proto: "tcp",
				scope: "internet",
			},
			{
				ts: NOW - 1000,
				event: "DESTROY",
				owner: "unit:caddy",
				ownerLabel: "caddy",
				direction: "in",
				peerIp: "192.168.1.23",
				peerName: "macbook.lan",
				port: 443,
				proto: "tcp",
				scope: "lan",
			},
		],
		rows: [row()],
		lossy: false,
		...over,
	};
}
