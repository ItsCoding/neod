import { z } from "zod";

// The Network tab of the Activity app (docs/superpowers/specs/2026-11-23-network-flows-design.md): who talks to whom.
// Everything the units, the parser child, the store and the browser agree on lives here: the connmark ids, the fixed
// capture command lines, and the shapes of the API.

// ---- constants shared with the installer ----

/** Connmark ids the installer's rules stamp host flows with (install/net/neo-flows-marks.sh). Mark 0 is "host (other)". */
export const FLOW_MARKS = {
	caddy: 0x11,
	cloudflared: 0x12,
	dns: 0x13,
	neo: 0x14,
	dockerd: 0x21,
	tailscaled: 0x22,
	sshd: 0x23,
	libvirtd: 0x24,
} as const;
/** The mask of every mark rule. Tailscale uses 0xff0000, so ours stays clear of it. */
export const FLOW_MARK_MASK = 0xffff;

/** Which `unit:<name>` owner a connmark means. */
export const FLOW_MARK_UNITS: Readonly<Record<number, string>> = {
	[FLOW_MARKS.caddy]: "caddy",
	[FLOW_MARKS.cloudflared]: "cloudflared",
	[FLOW_MARKS.dns]: "dns",
	[FLOW_MARKS.neo]: "neo",
	[FLOW_MARKS.dockerd]: "dockerd",
	[FLOW_MARKS.tailscaled]: "tailscaled",
	[FLOW_MARKS.sshd]: "sshd",
	[FLOW_MARKS.libvirtd]: "libvirtd",
};

/** The three sockets of the capture units. */
export const FLOW_SOCKET_DIR = "/run/neo-flows";
export const FLOW_SOCKETS = {
	ct: `${FLOW_SOCKET_DIR}/ct.sock`,
	ctdump: `${FLOW_SOCKET_DIR}/ctdump.sock`,
	pcap: `${FLOW_SOCKET_DIR}/pcap.sock`,
} as const;
export type FlowSourceKind = keyof typeof FLOW_SOCKETS;

/**
 * The capture filter of neo-flows-pcap@.service, as one line. It passes DNS queries and answers, TLS ClientHello records,
 * ARP, and IPv6 neighbour solicitations and advertisements, and nothing else. It is a constant in the unit file: nothing
 * neo sends can change it (a test compares the unit with this text).
 */
export const FLOW_PCAP_FILTER =
	"(udp and port 53) or (tcp and port 53) or (tcp and (tcp[((tcp[12:1] & 0xf0) >> 2)] = 0x16 and tcp[((tcp[12:1] & 0xf0) >> 2) + 5] = 0x01)) or arp or (icmp6 and (ip6[40] = 135 or ip6[40] = 136))";

/** The fixed command lines of the three units (ExecStart), for the unit tests. */
export const FLOW_UNIT_COMMANDS = {
	ct: "/usr/bin/stdbuf -oL /usr/sbin/conntrack -E -e NEW,DESTROY -o extended,timestamp,id -b 8388608",
	ctdump: "/usr/sbin/conntrack -L -o extended,timestamp,id",
	pcap: `/usr/bin/tcpdump -i any -nn -U -w - -s 2048 '${FLOW_PCAP_FILTER}'`,
} as const;

// ---- vocabulary ----

export const FLOW_DIRECTIONS = ["out", "in"] as const;
export const FlowDirection = z.enum(FLOW_DIRECTIONS);
export type FlowDirection = z.infer<typeof FlowDirection>;

export const FLOW_SCOPES = [
	"internet",
	"lan",
	"tailscale",
	"tunnel",
	"container",
	"host",
] as const;
export const FlowScope = z.enum(FLOW_SCOPES);
export type FlowScope = z.infer<typeof FlowScope>;

/**
 * Where a peer's name came from: a matched DNS answer, a TLS SNI, a reverse lookup, Tailscale's own list, neo's own knowledge
 * (a container, a gateway route, a service: "local"), or nothing (the IP).
 */
export const NAME_SOURCES = [
	"dns",
	"tls",
	"rdns",
	"tailscale",
	"local",
	"ip",
] as const;
export const NameSource = z.enum(NAME_SOURCES);
export type NameSource = z.infer<typeof NameSource>;

export const FLOW_OWNER_KINDS = [
	"stack",
	"container",
	"vm",
	"unit",
	"host",
] as const;
export const FlowOwnerKind = z.enum(FLOW_OWNER_KINDS);
export type FlowOwnerKind = z.infer<typeof FlowOwnerKind>;

/** `stack:<id>`, `container:<id>`, `vm:<uuid>`, `unit:<name>` or `host:other`. Printable, no control characters, short. */
export const OwnerKey = z
	.string()
	.min(3)
	.max(200)
	// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to refuse them
	.regex(/^(stack|container|vm|unit|host):[^\u0000-\u001f\u007f]+$/);
export type OwnerKey = z.infer<typeof OwnerKey>;

/** The owner of a flow nobody could name: no mark, no container, no VM. */
export const HOST_OTHER_OWNER: OwnerKey = "host:other";

// ---- one row of the destinations table ----

export const FlowRow = z.object({
	owner: OwnerKey,
	ownerLabel: z.string().max(200),
	ownerKind: FlowOwnerKind,
	direction: FlowDirection,
	peerIp: z.string().max(64),
	peerName: z.string().max(260),
	nameSource: NameSource,
	port: z.number().int().min(0).max(65535),
	proto: z.string().max(12),
	scope: FlowScope,
	bytesIn: z.number().nonnegative(),
	bytesOut: z.number().nonnegative(),
	connections: z.number().int().nonnegative(),
	firstSeen: z.number().int().nonnegative(),
	lastSeen: z.number().int().nonnegative(),
	isNew: z.boolean(),
	country: z.string().max(2).optional(),
	asOrg: z.string().max(200).optional(),
	/** A window that overlapped it lost conntrack events: the numbers are a lower bound. */
	lossy: z.boolean(),
});
export type FlowRow = z.infer<typeof FlowRow>;

export const FLOW_ROW_KEYS = Object.keys(FlowRow.shape) as [
	keyof FlowRow,
	...(keyof FlowRow)[],
];

// ---- query ----

export const FLOW_RANGES = ["live", "1h", "24h", "7d", "90d"] as const;
export const FlowRange = z.enum(FLOW_RANGES);
export type FlowRange = z.infer<typeof FlowRange>;

export const FlowQueryInput = z
	.object({
		range: FlowRange.default("1h"),
		owners: z.array(OwnerKey).max(50).default([]),
		direction: z.enum(["out", "in", "both"]).default("both"),
		scopes: z.array(FlowScope).max(FLOW_SCOPES.length).default([]),
		search: z.string().max(200).default(""),
		/** Only destinations of this network organisation (the whole name, as the GeoIP database gives it). */
		asOrg: z.string().max(200).default(""),
		/** Only destinations in this country (two letters). */
		country: z
			.string()
			.regex(/^([A-Za-z]{2})?$/)
			.default(""),
		sort: z
			.object({
				by: z.enum(FLOW_ROW_KEYS),
				dir: z.enum(["asc", "desc"]),
			})
			.strict()
			.default({ by: "bytesIn", dir: "desc" }),
		page: z.number().int().min(0).max(1000).default(0),
		pageSize: z.number().int().min(1).max(200).default(50),
	})
	.strict();
export type FlowQueryInput = z.infer<typeof FlowQueryInput>;

export const FlowGlobePoint = z.object({
	id: z.string().max(300),
	label: z.string().max(260),
	nameSource: NameSource,
	ip: z.string().max(64),
	port: z.number().int().min(0).max(65535),
	country: z.string().max(2).nullable(),
	asOrg: z.string().max(200).nullable(),
	/** Null when the destination could not be placed (no database, or a private address). */
	lat: z.number().min(-90).max(90).nullable(),
	lon: z.number().min(-180).max(180).nullable(),
	scope: FlowScope,
	owners: z.array(z.string().max(200)).max(50),
	bytesIn: z.number().nonnegative(),
	bytesOut: z.number().nonnegative(),
	isNew: z.boolean(),
});
export type FlowGlobePoint = z.infer<typeof FlowGlobePoint>;

export const FlowGlobeArc = z.object({
	point: z.string().max(300),
	direction: FlowDirection,
	bytes: z.number().nonnegative(),
});
export type FlowGlobeArc = z.infer<typeof FlowGlobeArc>;

export const FlowDiagramNode = z.object({
	id: z.string().max(300),
	label: z.string().max(260),
	/** Inbound sources, the owners, and the outbound groups: the three columns of the traffic map. */
	column: z.enum(["source", "owner", "group"]),
	kind: z.enum(["internet", "lan", "tailscale", "tunnel", "owner", "other"]),
	owner: OwnerKey.optional(),
	/** For an internet group: what its label is (the network's organisation or the country), so a click can filter by it. */
	by: z.enum(["asOrg", "country"]).optional(),
	bytes: z.number().nonnegative(),
});
export type FlowDiagramNode = z.infer<typeof FlowDiagramNode>;

export const FlowDiagramLink = z.object({
	source: z.string().max(300),
	target: z.string().max(300),
	bytes: z.number().nonnegative(),
});
export type FlowDiagramLink = z.infer<typeof FlowDiagramLink>;

export const FlowQueryResult = z.object({
	rows: z.array(FlowRow),
	total: z.number().int().nonnegative(),
	kpis: z.object({
		bytesIn: z.number().nonnegative(),
		bytesOut: z.number().nonnegative(),
		destinations: z.number().int().nonnegative(),
		newToday: z.number().int().nonnegative(),
		lossyWindows: z.number().int().nonnegative(),
	}),
	globe: z.object({
		points: z.array(FlowGlobePoint),
		arcs: z.array(FlowGlobeArc),
	}),
	diagram: z.object({
		nodes: z.array(FlowDiagramNode),
		links: z.array(FlowDiagramLink),
	}),
	/** The global row cap removed the oldest buckets: the tab says so. */
	capped: z.boolean().default(false),
});
export type FlowQueryResult = z.infer<typeof FlowQueryResult>;

// ---- status ----

export const FlowSourceState = z.enum([
	"connected",
	"restarting",
	"missing",
	"off",
]);
export type FlowSourceState = z.infer<typeof FlowSourceState>;

export const NetflowsStatus = z.object({
	enabled: z.boolean(),
	/** While set and in the future, everything is "learning": no badges, no alerts. */
	learningUntil: z.number().int().nonnegative().nullable(),
	sources: z.object({
		ct: FlowSourceState,
		ctdump: FlowSourceState,
		pcap: FlowSourceState,
	}),
	prereq: z.object({
		brNetfilter: z.boolean(),
		acct: z.boolean(),
		timestamp: z.boolean(),
		packages: z.boolean(),
		units: z.boolean(),
	}),
	geoip: z.object({
		country: z.enum(["ready", "missing"]),
		asn: z.object({
			state: z.enum(["ready", "missing"]),
			builtAt: z.number().int().nonnegative().optional(),
		}),
	}),
	lastLossy: z
		.array(
			z.object({
				from: z.number().int().nonnegative(),
				to: z.number().int().nonnegative(),
			}),
		)
		.max(20),
	counters: z.object({
		parseErrors: z.number().int().nonnegative(),
		dropped: z.number().int().nonnegative(),
		unmatchedDns: z.number().int().nonnegative(),
	}),
});
export type NetflowsStatus = z.infer<typeof NetflowsStatus>;

// ---- live ----

/** One connection event for the ticker: who opened or closed a connection to what. */
export const FlowTickerItem = z.object({
	ts: z.number().int().nonnegative(),
	event: z.enum(["NEW", "DESTROY"]),
	owner: OwnerKey,
	ownerLabel: z.string().max(200),
	direction: FlowDirection,
	peerIp: z.string().max(64),
	peerName: z.string().max(260),
	port: z.number().int().min(0).max(65535),
	proto: z.string().max(12),
	scope: FlowScope,
});
export type FlowTickerItem = z.infer<typeof FlowTickerItem>;

/** What `live` sends every two seconds: the connections that opened or closed since the last message, and the last minute. */
export const FlowLive = z.object({
	at: z.number().int().nonnegative(),
	ticker: z.array(FlowTickerItem).max(100),
	/** The last minute by destination and service, biggest first. */
	rows: z.array(FlowRow).max(200),
	/** A conntrack window of the last minute was lossy. */
	lossy: z.boolean(),
});
export type FlowLive = z.infer<typeof FlowLive>;

// ---- new destinations and alerts ----

export const NewDestination = z.object({
	owner: OwnerKey,
	ownerLabel: z.string().max(200),
	/** The "new" key: a verified DNS name, or the IP. */
	key: z.string().max(300),
	basis: z.enum(["name", "ip"]),
	firstSeen: z.number().int().nonnegative(),
	dismissed: z.boolean(),
});
export type NewDestination = z.infer<typeof NewDestination>;

export const FlowAlertInput = z
	.object({ owner: OwnerKey, on: z.boolean() })
	.strict();
export type FlowAlertInput = z.infer<typeof FlowAlertInput>;

export const DismissNewInput = z
	.object({ owner: OwnerKey, key: z.string().min(1).max(300) })
	.strict();
export type DismissNewInput = z.infer<typeof DismissNewInput>;

/** Owners whose peers change by design: the tab notes it next to their "Tell me" switch. */
export const FLOW_GATEWAY_OWNERS = [
	"unit:caddy",
	"unit:cloudflared",
	"unit:tailscaled",
	"unit:dockerd",
] as const;

// ---- the owners of a range ----

/** The owners that have traffic in a range, for the pickers of the tab: a small answer, whatever the other filters are. */
export const FlowOwnersInput = z.object({ range: FlowRange }).strict();
export type FlowOwnersInput = z.infer<typeof FlowOwnersInput>;

export const FlowOwner = z.object({
	owner: OwnerKey,
	label: z.string().max(260),
	/** Bytes in both directions in the range. */
	bytes: z.number().nonnegative(),
});
export type FlowOwner = z.infer<typeof FlowOwner>;
export const FlowOwners = z.array(FlowOwner).max(500);

// ---- the history of one row ----

/** Which row of the destinations table: the key of its history (the sparkline of an expanded row). */
export const FlowSeriesInput = z
	.object({
		owner: OwnerKey,
		direction: FlowDirection,
		peerIp: z.string().max(64),
		port: z.number().int().min(0).max(65535),
		proto: z.string().max(12),
		scope: FlowScope,
		range: FlowRange,
	})
	.strict();
export type FlowSeriesInput = z.infer<typeof FlowSeriesInput>;

/** Bytes per step of the range: 5 minutes up to 7 days, a day for 90 days. Steps without traffic are left out. */
export const FlowSeries = z.object({
	stepMs: z.number().int().positive(),
	points: z
		.array(
			z.object({
				t: z.number().int().nonnegative(),
				bytesIn: z.number().nonnegative(),
				bytesOut: z.number().nonnegative(),
			}),
		)
		.max(3000),
});
export type FlowSeries = z.infer<typeof FlowSeries>;
