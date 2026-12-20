import { z } from "zod";

// The LAN devices of the Network app: what neo learns from the ARP table and its own sweep, what the owner adds by hand, and
// what Wake-on-LAN needs. A MAC address is the identity of a device. Names that come from the network are untrusted text.

/** `aa:bb:cc:dd:ee:ff` in lower case from `AA-BB-CC-DD-EE-FF`, `aa:bb:cc:dd:ee:ff` or `aabbccddeeff`; null for anything else. */
export function normalizeMac(raw: string): string | null {
	const text = raw.trim().toLowerCase();
	const pairs = /^[0-9a-f]{2}([:-])(?:[0-9a-f]{2}\1){4}[0-9a-f]{2}$/.test(text)
		? text.split(/[:-]/)
		: /^[0-9a-f]{12}$/.test(text)
			? (text.match(/../g) ?? [])
			: null;
	return pairs && pairs.length === 6 ? pairs.join(":") : null;
}

/** A device's MAC address: unicast and not all zeros (a multicast or broadcast address names no device and cannot be woken). */
export const LanMac = z
	.string()
	.transform((raw, ctx) => {
		const mac = normalizeMac(raw);
		if (mac === null) {
			ctx.addIssue({ code: "custom", message: "Not a MAC address" });
			return z.NEVER;
		}
		return mac;
	})
	.refine(
		(mac) =>
			mac !== "00:00:00:00:00:00" &&
			(Number.parseInt(mac.slice(0, 2), 16) & 1) === 0,
		"Not the MAC address of a device",
	);
export type LanMac = z.infer<typeof LanMac>;

export const LanDeviceKind = z.enum([
	"computer",
	"laptop",
	"phone",
	"tablet",
	"tv",
	"console",
	"printer",
	"nas",
	"router",
	"iot",
	"other",
]);
export type LanDeviceKind = z.infer<typeof LanDeviceKind>;

/** A name typed by the owner: trimmed, 1 to 63 characters, no control characters. */
export const LanName = z
	.string()
	.trim()
	.min(1)
	.max(63)
	.regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u);

const LanNote = z.string().max(500);

export const LanAutoSource = z.enum(["dns", "mdns", "netbios"]);
export type LanAutoSource = z.infer<typeof LanAutoSource>;

export const LanDevice = z.object({
	mac: LanMac,
	/** The owner's name. */
	name: z.string().nullable(),
	/** A name from the network (reverse DNS, mDNS, NetBIOS), cleaned. */
	autoName: z.string().nullable(),
	autoSource: LanAutoSource.nullable(),
	/** The name shown: the owner's, else the auto name, else "<maker> device", else the MAC. */
	displayName: z.string(),
	maker: z.string().nullable(),
	kind: LanDeviceKind.nullable(),
	note: z.string().nullable(),
	pinned: z.boolean(),
	/** Added by hand (it can be woken before it was ever seen). */
	manual: z.boolean(),
	/** Seen during the learning period or marked known: raises no new-device alert. */
	known: z.boolean(),
	/** What raises the new-device alert: not known, not added by hand, not a neo machine, and not muted as a private address. */
	isNew: z.boolean(),
	/** A locally administered (private) address: a phone's per-network MAC; it has no maker. */
	privateMac: z.boolean(),
	online: z.boolean(),
	firstSeen: z.number(),
	lastSeen: z.number().nullable(),
	ipv4: z.string().nullable(),
	ipv6: z.array(z.string()),
	/** The neo machine this MAC belongs to. */
	vm: z.object({ name: z.string() }).nullable(),
	isGateway: z.boolean(),
	graphX: z.number().nullable(),
	graphY: z.number().nullable(),
});
export type LanDevice = z.infer<typeof LanDevice>;

export const MAX_LAN_DEVICES = 2000;
export const MAX_SWEEP_MINUTES = 60;
export const DEFAULT_SWEEP_MINUTES = 5;

export const LanSettings = z.object({
	/** 0 = off. */
	sweepMinutes: z.number().int().min(0).max(MAX_SWEEP_MINUTES),
	/** No new-device alert for private (per-network) MACs. */
	mutePrivate: z.boolean(),
});
export type LanSettings = z.infer<typeof LanSettings>;
export const DEFAULT_LAN_SETTINGS: LanSettings = {
	sweepMinutes: DEFAULT_SWEEP_MINUTES,
	mutePrivate: false,
};

export const VmRef = z.object({
	name: z.string(),
	title: z.string(),
	mac: z.string(),
	ip: z.string().nullable(),
	running: z.boolean(),
});
export type VmRef = z.infer<typeof VmRef>;

export const DockerRef = z.object({
	network: z.string(),
	stack: z.string().nullable(),
	containers: z.number().int().min(0),
	lanBlocked: z.boolean(),
});
export type DockerRef = z.infer<typeof DockerRef>;

export const LanTopology = z.object({
	lan: z.object({
		iface: z.string(),
		address: z.string(),
		prefix: z.number().int(),
		sweep: z.enum(["on", "off", "refused"]),
		refusal: z.string().nullable(),
	}),
	gateway: z.object({ ip: z.string(), mac: z.string().nullable() }).nullable(),
	neo: z.object({ name: z.string(), ip: z.string(), mac: z.string() }),
	devices: z.array(LanDevice),
	inside: z.object({
		bridgedVms: z.array(VmRef),
		natVms: z.array(VmRef),
		docker: z.array(DockerRef),
	}),
	tailnet: z.array(z.object({ name: z.string(), ips: z.array(z.string()) })),
});
export type LanTopology = z.infer<typeof LanTopology>;

export const WakeState = z.object({
	state: z.enum(["idle", "waiting", "awake", "noAnswer", "sent"]),
	sentAt: z.number().nullable(),
	answeredAfterMs: z.number().nullable(),
});
export type WakeState = z.infer<typeof WakeState>;

export const PresenceInterval = z.object({
	from: z.number(),
	/** Null while the device is online. */
	to: z.number().nullable(),
});
export type PresenceInterval = z.infer<typeof PresenceInterval>;

export const LanPresence = z.object({
	intervals: z.array(PresenceInterval),
	/** Online share (0..1) of the time observed in the window; null before anything was observed. */
	uptime: z.number().min(0).max(1).nullable(),
});
export type LanPresence = z.infer<typeof LanPresence>;

export const MacInput = z.object({ mac: LanMac });
export type MacInput = z.infer<typeof MacInput>;

export const LanAddInput = z.object({
	name: LanName,
	mac: LanMac,
	kind: LanDeviceKind.optional(),
	note: LanNote.optional(),
});
export type LanAddInput = z.infer<typeof LanAddInput>;

/** `name: null` (or an empty string) clears the owner's name; `kind: null` goes back to the automatic icon. */
export const LanUpdateInput = z.object({
	mac: LanMac,
	name: z
		.string()
		.trim()
		.max(63)
		.regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u)
		.nullable()
		.optional(),
	kind: LanDeviceKind.nullable().optional(),
	note: LanNote.nullable().optional(),
	pinned: z.boolean().optional(),
	known: z.boolean().optional(),
});
export type LanUpdateInput = z.infer<typeof LanUpdateInput>;

const POSITION_LIMIT = 100_000;

/** The id of a graph node: `device:<mac>`, `vm:`, `docker:`, `seg:` and `peer:` ids, or one of the three fixed nodes. */
export const GraphNodeId = z
	.string()
	.max(80)
	.regex(
		/^(?:(?:device|vm|docker|seg|peer):[^\p{Cc}\s]+|internet|router|neo)$/u,
	);

export const GraphPositionInput = z.object({
	id: GraphNodeId,
	x: z.number().finite().min(-POSITION_LIMIT).max(POSITION_LIMIT),
	y: z.number().finite().min(-POSITION_LIMIT).max(POSITION_LIMIT),
});
export type GraphPositionInput = z.infer<typeof GraphPositionInput>;

/** Positions of the nodes that are not devices (device positions live on the device). */
export const LanGraphPositions = z.record(
	z.string(),
	z.object({ x: z.number(), y: z.number() }),
);
export type LanGraphPositions = z.infer<typeof LanGraphPositions>;
