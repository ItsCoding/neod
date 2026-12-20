import { z } from "zod";

/** The states `tailscale status --json` reports as `BackendState`, plus `unknown` for anything else (or no answer). */
export const TailscaleBackend = z.enum([
	"running",
	"needs-login",
	"stopped",
	"starting",
	"no-state",
	"unknown",
]);
export type TailscaleBackend = z.infer<typeof TailscaleBackend>;

/** Tailscale's IPv4 addresses are all in 100.64.0.0/10 (CGNAT space), its IPv6 addresses in fd7a:115c:a1e0::/48. */
export function isTailscaleIpv4(value: string): boolean {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
	if (!m) return false;
	const parts = m.slice(1).map(Number);
	if (parts.some((p) => p > 255)) return false;
	if (m.slice(1).some((p) => p.length > 1 && p.startsWith("0"))) return false;
	return parts[0] === 100 && (parts[1] ?? 0) >= 64 && (parts[1] ?? 0) <= 127;
}

export function isTailscaleIpv6(value: string): boolean {
	return (
		z.ipv6().safeParse(value).success &&
		/^fd7a:115c:a1e0:/i.test(value) &&
		value.length <= 45
	);
}

/** An IPv4 or IPv6 network in `address/bits` form (`10.10.0.0/24`, `fd00::/64`). Only the form is checked here. */
export function isCidr(value: string): boolean {
	const m = /^([^/]+)\/([0-9]{1,3})$/.exec(value);
	if (!m) return false;
	const address = m[1] ?? "";
	const bits = Number(m[2]);
	if (z.ipv4().safeParse(address).success) return bits <= 32;
	if (z.ipv6().safeParse(address).success) return bits <= 128;
	return false;
}

/** A local network a route can overlap: the label the UI shows (`LAN 192.168.1.0/24`) and its IPv4 network. */
export interface LocalNetwork {
	label: string;
	cidr: string;
}

/**
 * A subnet route a peer advertises. `overlaps` lists the local networks it overlaps (their labels, empty when none): a
 * route that overlaps the LAN, a bridge or a Docker pool must not be accepted blindly.
 */
export const TailscaleRoute = z.strictObject({
	cidr: z
		.string()
		.max(50)
		.refine(isCidr, "must be an IPv4 or IPv6 network, e.g. 10.10.0.0/24"),
	overlaps: z.array(z.string().max(120)).max(8),
});
export type TailscaleRoute = z.infer<typeof TailscaleRoute>;

/** One peer of the tailnet that advertises at least one subnet route. */
export const TailscaleAdvertisedPeer = z.strictObject({
	/** The peer's host name in the tailnet (plain text, not a DNS name). */
	peer: z
		.string()
		.min(1)
		.max(253)
		.regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
	routes: z.array(TailscaleRoute).min(1).max(20),
});
export type TailscaleAdvertisedPeer = z.infer<typeof TailscaleAdvertisedPeer>;

/** A peer of the tailnet by its addresses (the Network tab names the peer of a flow with it). */
export const TailscalePeerName = z.strictObject({
	/** The peer's DNS name without the trailing dot, or its host name when it has no DNS name. */
	name: z
		.string()
		.min(1)
		.max(253)
		.regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
	ips: z
		.array(
			z.string().refine((ip) => isTailscaleIpv4(ip) || isTailscaleIpv6(ip)),
		)
		.min(1)
		.max(4),
});
export type TailscalePeerName = z.infer<typeof TailscalePeerName>;

/** A route this host advertises to the tailnet. `problem` says why it breaks neo's rules (set by hand, or the LAN changed). */
export const TailscaleAdvertisedRoute = z.strictObject({
	cidr: z.string().max(18).refine(isCidr),
	approved: z.boolean(),
	problem: z.string().max(200).nullable(),
});
export type TailscaleAdvertisedRoute = z.infer<typeof TailscaleAdvertisedRoute>;

/**
 * What neo knows about the host's Tailscale. Everything but `installed` and `backend` is null when unknown. A logged-out
 * or stopped daemon is a normal answer, never an error.
 */
export const TailscaleStatus = z
	.strictObject({
		installed: z.boolean(),
		backend: TailscaleBackend,
		/** The host's Tailscale IPv4 address (100.64.0.0/10); the address neo's private DNS binds to. */
		ipv4: z.string().refine(isTailscaleIpv4).nullable(),
		ipv6: z.string().refine(isTailscaleIpv6).nullable(),
		/** The machine's name in the tailnet, without the trailing dot: `neo.example-tailnet.ts.net`. */
		dnsName: z
			.string()
			.max(253)
			.regex(
				/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i,
			)
			.nullable(),
		/** The tailnet's name as Tailscale shows it (an account name or `example-tailnet.ts.net`). */
		tailnet: z
			.string()
			.max(253)
			.regex(/^[^\p{Cc}\p{Zl}\p{Zp}]*$/u)
			.nullable(),
		/** The login link while the backend is `needs-login`; always https. */
		authUrl: z
			.string()
			.max(2048)
			.refine((u) => {
				try {
					return new URL(u).protocol === "https:";
				} catch {
					return false;
				}
			})
			.nullable(),
		/** Warnings Tailscale reports about itself (a few short lines of plain text). */
		health: z.array(z.string().max(300)).max(20),
		version: z
			.string()
			.max(64)
			.regex(/^[0-9A-Za-z.+~_-]+$/)
			.nullable(),
		/**
		 * The daemon's `RouteAll` (accept-routes): true when the host takes the subnet routes peers advertise. Read from
		 * `tailscale debug prefs` (read-only); null while the daemon is not running or the answer cannot be read.
		 */
		acceptRoutes: z.boolean().nullable(),
		/** Peers that advertise subnet routes (exit nodes excluded); empty unless the daemon runs. */
		advertisedByPeers: z.array(TailscaleAdvertisedPeer).max(50),
		/**
		 * The IPv4 routes this host advertises to the tailnet (the daemon's `AdvertiseRoutes`) that neo manages, each with
		 * whether the tailnet approved it (it is in the host's own `PrimaryRoutes`) and what breaks the rules, if anything.
		 * Default routes (an exit node) are not in it. Empty unless the daemon runs.
		 */
		advertised: z.array(TailscaleAdvertisedRoute).max(50),
		/**
		 * Whether `advertised` is what the daemon advertises. False while the daemon does not run, or when `tailscale debug
		 * prefs` cannot be read: the list is then unknown, not empty, and neo changes nothing.
		 */
		advertisedKnown: z.boolean(),
		/**
		 * Entries of `AdvertiseRoutes` that neo does not manage and never changes (IPv6, 4via6, unreadable, beyond the cap),
		 * as plain text. Default routes are not in it (see `advertisedExitNode`).
		 */
		advertisedOther: z.array(z.string().max(100)).max(50),
		/** True when `AdvertiseRoutes` holds a default route (`0.0.0.0/0` or `::/0`): this host is set up as an exit node. */
		advertisedExitNode: z.boolean(),
		/** The LAN network the advertised routes must lie in (the server fills it); null when unknown. */
		lanCidr: z.string().max(18).refine(isCidr).nullable(),
		/** Every peer of the tailnet with its addresses (at most 500; empty unless the daemon runs). */
		peers: z.array(TailscalePeerName).max(500),
	})
	.strict();
export type TailscaleStatus = z.infer<typeof TailscaleStatus>;

/**
 * `network.tailscale.setRoutes`: the whole new list (the server normalises and checks it; the helper checks again) and
 * `previous`, the list the client saw: the server refuses when the host's list is another one by now.
 */
export const TailscaleSetRoutesInput = z.object({
	routes: z.array(z.string().max(43)).max(20),
	previous: z.array(z.string().max(43)).max(50),
});
export type TailscaleSetRoutesInput = z.infer<typeof TailscaleSetRoutesInput>;

// ---- reading `tailscale status --json` ----

/** `tailscale status --json` lists every peer; a big tailnet is megabytes. Past this size the answer is not parsed. */
const MAX_JSON_CHARS = 8 * 1024 * 1024;

/**
 * The fields of `tailscale status --json` that are read. The output belongs to a daemon that talks to the internet, so
 * everything is optional, wrong types make the whole answer `unknown`, and every value that is kept is checked again
 * (an address must be a tailnet address, a name must be a DNS name, a link must be https).
 */
const RawTailscaleStatus = z.looseObject({
	BackendState: z.string().optional(),
	AuthURL: z.string().nullish(),
	Version: z.string().nullish(),
	Health: z.array(z.unknown()).nullish(),
	Self: z
		.looseObject({
			TailscaleIPs: z.array(z.string()).nullish(),
			DNSName: z.string().nullish(),
			/** The routes of this host the tailnet approved (and serves). */
			PrimaryRoutes: z.array(z.unknown()).nullish(),
		})
		.nullish(),
	CurrentTailnet: z.looseObject({ Name: z.string().nullish() }).nullish(),
	/** The peers, a map by node id. Read one by one (`peersOf`): one odd peer must not make the whole answer unknown. */
	Peer: z.unknown().optional(),
});

/** The fields of one peer that are read; `PrimaryRoutes` and `AllowedIPs` are the subnet routes it serves. */
const RawPeer = z.looseObject({
	HostName: z.string().nullish(),
	DNSName: z.string().nullish(),
	TailscaleIPs: z.array(z.unknown()).nullish(),
	PrimaryRoutes: z.array(z.unknown()).nullish(),
	AllowedIPs: z.array(z.unknown()).nullish(),
});

/** The routes a peer serves, without the addresses of the tailnet itself and without the default routes (exit nodes). */
function advertisedRoutes(peer: z.infer<typeof RawPeer>): string[] {
	const seen = new Set<string>();
	for (const value of [
		...(peer.PrimaryRoutes ?? []),
		...(peer.AllowedIPs ?? []),
	]) {
		if (typeof value !== "string" || !isCidr(value)) continue;
		if (value === "0.0.0.0/0" || value === "::/0") continue;
		const [address = "", bits = ""] = value.split("/");
		// The peer's own tailnet address: 100.64/10 as a /32, fd7a:115c:a1e0::/48 as a /128.
		if (bits === "32" && isTailscaleIpv4(address)) continue;
		if (bits === "128" && isTailscaleIpv6(address)) continue;
		seen.add(value);
	}
	return [...seen].slice(0, 20);
}

/** The peers of the tailnet that serve routes, by host name, in name order. Peers that cannot be read are skipped. */
function advertisedByPeers(peers: unknown): TailscaleAdvertisedPeer[] {
	if (typeof peers !== "object" || peers === null || Array.isArray(peers))
		return [];
	const out: TailscaleAdvertisedPeer[] = [];
	for (const value of Object.values(peers)) {
		const parsed = RawPeer.safeParse(value);
		if (!parsed.success) continue;
		const routes = advertisedRoutes(parsed.data);
		if (routes.length === 0) continue;
		const name = plainLine(
			parsed.data.HostName ||
				(parsed.data.DNSName ?? "").replace(/\..*$/, "") ||
				"",
		);
		const peer = TailscaleAdvertisedPeer.shape.peer.safeParse(name);
		if (!peer.success) continue;
		out.push({
			peer: peer.data,
			routes: routes.map((cidr) => ({ cidr, overlaps: [] })),
		});
	}
	return out.sort((a, b) => a.peer.localeCompare(b.peer)).slice(0, 50);
}

/** The peers of the tailnet with their addresses, in name order. A peer that cannot be read is skipped. */
function peerNames(peers: unknown): TailscalePeerName[] {
	if (typeof peers !== "object" || peers === null || Array.isArray(peers))
		return [];
	const out: TailscalePeerName[] = [];
	for (const value of Object.values(peers)) {
		const parsed = RawPeer.safeParse(value);
		if (!parsed.success) continue;
		const ips = (parsed.data.TailscaleIPs ?? []).filter(
			(ip): ip is string =>
				typeof ip === "string" && (isTailscaleIpv4(ip) || isTailscaleIpv6(ip)),
		);
		const name = plainLine(
			(parsed.data.DNSName ?? "").replace(/\.$/, "") ||
				parsed.data.HostName ||
				"",
		);
		const peer = TailscalePeerName.safeParse({ name, ips: ips.slice(0, 4) });
		if (peer.success) out.push(peer.data);
	}
	return out.sort((a, b) => a.name.localeCompare(b.name)).slice(0, 500);
}

const BACKENDS: Record<string, TailscaleBackend> = {
	Running: "running",
	NeedsLogin: "needs-login",
	Stopped: "stopped",
	Starting: "starting",
	NoState: "no-state",
};

/** The answer for a daemon that cannot be read: `installed` as given, backend `unknown`, a line of health text. */
export const tailscaleUnknown = (
	installed: boolean,
	health: string[] = [],
): TailscaleStatus => ({
	installed,
	backend: "unknown",
	ipv4: null,
	ipv6: null,
	dnsName: null,
	tailnet: null,
	authUrl: null,
	health,
	version: null,
	acceptRoutes: null,
	advertisedByPeers: [],
	advertised: [],
	advertisedKnown: false,
	advertisedOther: [],
	advertisedExitNode: false,
	lanCidr: null,
	peers: [],
});

/** One line of plain text: control characters become spaces, at most 300 characters. */
export const plainLine = (text: string): string =>
	text
		.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
		.trim()
		.slice(0, 300);

/** Keeps a value only when the status schema accepts it on its own. */
function keep<K extends keyof TailscaleStatus>(
	key: K,
	value: TailscaleStatus[K],
): TailscaleStatus[K] | null {
	const shape = TailscaleStatus.shape[key] as z.ZodType;
	return shape.safeParse(value).success ? value : null;
}

/** Maps the raw JSON of the CLI to a `TailscaleStatus`; an answer that cannot be read is `unknown`, never a throw. */
export function parseTailscaleStatus(stdout: string): TailscaleStatus {
	if (stdout.length > MAX_JSON_CHARS)
		return tailscaleUnknown(true, ["Tailscale's answer was too large to read"]);
	let json: unknown;
	try {
		json = JSON.parse(stdout);
	} catch {
		return tailscaleUnknown(true, ["Tailscale's answer was not JSON"]);
	}
	const parsed = RawTailscaleStatus.safeParse(json);
	if (!parsed.success)
		return tailscaleUnknown(true, ["Tailscale's answer was not readable"]);
	const raw = parsed.data;

	const ips = raw.Self?.TailscaleIPs ?? [];
	const ipv4 = ips.find((ip) => isTailscaleIpv4(ip)) ?? null;
	const ipv6 = ips.find((ip) => isTailscaleIpv6(ip)) ?? null;
	const dnsName = (raw.Self?.DNSName ?? "").replace(/\.$/, "").toLowerCase();
	const health = (raw.Health ?? [])
		.filter((h): h is string => typeof h === "string")
		.map(plainLine)
		.filter((h) => h !== "")
		.slice(0, 20);
	const authUrl = raw.AuthURL ? raw.AuthURL.trim() : "";
	const backend = BACKENDS[raw.BackendState ?? ""] ?? "unknown";

	return {
		installed: true,
		backend,
		// An address is only handed out while the daemon runs: it is what other services bind to.
		ipv4: backend === "running" ? ipv4 : null,
		ipv6: backend === "running" ? ipv6 : null,
		dnsName: dnsName ? keep("dnsName", dnsName) : null,
		tailnet: raw.CurrentTailnet?.Name
			? keep("tailnet", raw.CurrentTailnet.Name)
			: null,
		authUrl: authUrl ? keep("authUrl", authUrl) : null,
		health,
		version: raw.Version ? keep("version", raw.Version.trim()) : null,
		// The adapter fills `acceptRoutes` from `tailscale debug prefs`; the peers' routes are read here.
		acceptRoutes: null,
		advertisedByPeers: backend === "running" ? advertisedByPeers(raw.Peer) : [],
		// The adapter takes the list from `tailscale debug prefs`; here only the approved ones (`PrimaryRoutes` of Self) are
		// known, so those are listed as approved. The server fills `lanCidr` and each `problem`.
		advertised:
			backend === "running"
				? ipv4Cidrs(raw.Self?.PrimaryRoutes).map((cidr) => ({
						cidr,
						approved: true,
						problem: null,
					}))
				: [],
		// Not known until the adapter has read `debug prefs`.
		advertisedKnown: false,
		advertisedOther: [],
		advertisedExitNode: false,
		lanCidr: null,
		peers: backend === "running" ? peerNames(raw.Peer) : [],
	};
}

/** `tailscale debug prefs` JSON: the `RouteAll` flag (accept-routes); null when it is not there or not readable. */
export function parseTailscalePrefs(stdout: string): boolean | null {
	if (stdout.length > MAX_JSON_CHARS) return null;
	let json: unknown;
	try {
		json = JSON.parse(stdout);
	} catch {
		return null;
	}
	const parsed = z
		.looseObject({ RouteAll: z.boolean().optional() })
		.safeParse(json);
	return parsed.success && typeof parsed.data.RouteAll === "boolean"
		? parsed.data.RouteAll
		: null;
}

/** The IPv4 range of a network as [first, last] address numbers (the host bits are masked off); null for other input. */
export function ipv4Range(cidr: string): [number, number] | null {
	const m = /^([0-9.]+)\/([0-9]{1,2})$/.exec(cidr);
	const bits = Number(m?.[2]);
	if (!m || !z.ipv4().safeParse(m[1]).success || bits > 32) return null;
	const [a = 0, b = 0, c = 0, d = 0] = (m[1] ?? "").split(".").map(Number);
	const size = 2 ** (32 - bits);
	const value = ((a * 256 + b) * 256 + c) * 256 + d;
	const first = Math.floor(value / size) * size;
	return [first, first + size - 1];
}

/**
 * The local networks a route overlaps (their labels, in the order given, at most 8). IPv6 routes overlap nothing here:
 * the local networks checked are the IPv4 ones of the LAN, the bridges and the Docker pools.
 */
export function routeOverlaps(cidr: string, local: LocalNetwork[]): string[] {
	const route = ipv4Range(cidr);
	if (!route) return [];
	const labels = new Set<string>();
	for (const net of local) {
		const range = ipv4Range(net.cidr);
		if (range && range[0] <= route[1] && route[0] <= range[1])
			labels.add(net.label);
	}
	return [...labels].slice(0, 8);
}

/** The status with each advertised route's `overlaps` worked out against the host's local networks. */
export function withRouteOverlaps(
	status: TailscaleStatus,
	local: LocalNetwork[],
): TailscaleStatus {
	return {
		...status,
		advertisedByPeers: status.advertisedByPeers.map((peer) => ({
			...peer,
			routes: peer.routes.map((route) => ({
				...route,
				overlaps: routeOverlaps(route.cidr, local),
			})),
		})),
	};
}

// ---- routes this host advertises to the tailnet ----

/** The most routes the NUC advertises at once. */
export const MAX_ADVERTISED_ROUTES = 20;

/** The IPv4 address as a number; null unless it is four decimal parts of 0-255 without leading zeros. */
function ipv4ToNumber(address: string): number | null {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
	if (!m) return null;
	let value = 0;
	for (const part of m.slice(1)) {
		if (part.length > 1 && part.startsWith("0")) return null;
		const n = Number(part);
		if (n > 255) return null;
		value = value * 256 + n;
	}
	return value;
}

function numberToIpv4(value: number): string {
	return [24, 16, 8, 0]
		.map((shift) => Math.floor(value / 2 ** shift) % 256)
		.join(".");
}

/**
 * One route as the owner types it: an IPv4 address (stored as `/32`) or an IPv4 network whose host bits are zero.
 * Returns the canonical `address/bits`.
 */
export function normalizeAdvertiseRoute(
	input: string,
): { ok: true; cidr: string } | { ok: false; reason: string } {
	const text = input.trim();
	if (text.includes(":")) return { ok: false, reason: "only IPv4" };
	const garbage = {
		ok: false,
		reason: "not an IPv4 address or range",
	} as const;
	const m = /^([0-9.]+)(?:\/(\d{1,2}))?$/.exec(text);
	if (!m) return garbage;
	const value = ipv4ToNumber(m[1] ?? "");
	if (value === null) return garbage;
	const bits = m[2] === undefined ? 32 : Number(m[2]);
	if (bits > 32) return garbage;
	const size = 2 ** (32 - bits);
	const network = Math.floor(value / size) * size;
	if (network !== value)
		return {
			ok: false,
			reason: `host bits are set; did you mean ${numberToIpv4(network)}/${bits}?`,
		};
	return { ok: true, cidr: `${numberToIpv4(value)}/${bits}` };
}

/** Why a canonical route breaks the rules for a NUC with this LAN network; null when it is fine. */
export function routeProblem(
	cidr: string,
	lanCidr: string | null,
): string | null {
	const normalized = normalizeAdvertiseRoute(cidr);
	if (!normalized.ok) return normalized.reason;
	if (normalized.cidr === "0.0.0.0/0")
		return "the default route is never allowed";
	const lan = lanCidr === null ? null : ipv4Range(lanCidr);
	if (lan === null) return "the LAN network is not known";
	const route = ipv4Range(normalized.cidr);
	if (route && route[0] >= lan[0] && route[1] <= lan[1]) return null;
	return `not inside the LAN ${lanCidr}`;
}

/**
 * The rules for a list the owner saves: every route normalised, duplicates dropped, sorted by network and then prefix,
 * at most 20, each fully inside the LAN, never the default route. An empty list (clear everything) is always fine.
 */
export function checkAdvertiseRoutes(
	routes: string[],
	lanCidr: string | null,
): { ok: true; routes: string[] } | { ok: false; reason: string } {
	const cidrs = new Set<string>();
	for (const input of routes) {
		const normalized = normalizeAdvertiseRoute(input);
		if (!normalized.ok)
			return { ok: false, reason: `${input.trim()}: ${normalized.reason}` };
		cidrs.add(normalized.cidr);
	}
	if (cidrs.size > MAX_ADVERTISED_ROUTES)
		return { ok: false, reason: `at most ${MAX_ADVERTISED_ROUTES} routes` };
	if (cidrs.size === 0) return { ok: true, routes: [] };
	if (lanCidr === null || ipv4Range(lanCidr) === null)
		return { ok: false, reason: "the LAN network is not known" };
	for (const cidr of cidrs) {
		const problem = routeProblem(cidr, lanCidr);
		if (problem !== null) return { ok: false, reason: `${cidr}: ${problem}` };
	}
	const sorted = [...cidrs].sort((a, b) => {
		const [addrA = "", bitsA = ""] = a.split("/");
		const [addrB = "", bitsB = ""] = b.split("/");
		return (
			(ipv4ToNumber(addrA) ?? 0) - (ipv4ToNumber(addrB) ?? 0) ||
			Number(bitsA) - Number(bitsB)
		);
	});
	return { ok: true, routes: sorted };
}

const RFC1918: [number, number][] = [
	"10.0.0.0/8",
	"172.16.0.0/12",
	"192.168.0.0/16",
].map((cidr) => ipv4Range(cidr) ?? [0, 0]);

/**
 * The root helper's own check of a route (it cannot see the LAN): canonical IPv4 `address/bits` exactly as given,
 * prefix 8 to 32, fully inside 10/8, 172.16/12 or 192.168/16. That also rules out the default route.
 */
export function isHelperSafeRoute(cidr: string): boolean {
	if (!cidr.includes("/")) return false;
	const normalized = normalizeAdvertiseRoute(cidr);
	if (!normalized.ok || normalized.cidr !== cidr) return false;
	const bits = Number(cidr.split("/")[1]);
	if (bits < 8 || bits > 32) return false;
	const route = ipv4Range(cidr);
	return (
		route !== null &&
		RFC1918.some(([first, last]) => route[0] >= first && route[1] <= last)
	);
}

/** The default routes of an exit node. neo never sets or removes them. */
const DEFAULT_ROUTES = new Set(["0.0.0.0/0", "::/0"]);

/** The canonical IPv4 networks (`address/bits`) in a list of unknown content, without duplicates, at most 50. */
function ipv4Cidrs(values: unknown): string[] {
	if (!Array.isArray(values)) return [];
	const out = new Set<string>();
	for (const value of values) {
		if (typeof value !== "string" || !value.includes("/")) continue;
		const normalized = normalizeAdvertiseRoute(value);
		if (normalized.ok && normalized.cidr === value) out.add(value);
	}
	return [...out].slice(0, 50);
}

/** What `tailscale debug prefs` says about the routes this host advertises. */
export interface AdvertiseRoutesRead {
	/** False when the list could not be read (not an object, no `AdvertiseRoutes` key, or not a list): all else is empty. */
	known: boolean;
	/** The canonical IPv4 networks neo manages (not a default route), without duplicates, at most 50. */
	managed: string[];
	/** Every other entry as short plain text: IPv6, 4via6, junk, and IPv4 networks beyond the 50. At most 50. */
	other: string[];
	/** A default route (`0.0.0.0/0` or `::/0`) is advertised: an exit node. */
	exitNode: boolean;
}

const MAX_MANAGED = 50;
const MAX_OTHER = 50;

/**
 * The `AdvertiseRoutes` of `tailscale debug prefs` (already parsed JSON). A JSON `null` (Go's empty list) is a known empty
 * list; a missing key, a non-list or a non-object is unknown. Default routes only set `exitNode`: they belong to an exit
 * node setup, not to neo. Nothing is dropped silently: whatever is neither a default route nor a canonical IPv4 network
 * (and fits the cap) lands in `other`.
 */
export function parseAdvertiseRoutes(prefs: unknown): AdvertiseRoutesRead {
	const unknown = { known: false, managed: [], other: [], exitNode: false };
	if (typeof prefs !== "object" || prefs === null) return unknown;
	const raw = (prefs as { AdvertiseRoutes?: unknown }).AdvertiseRoutes;
	if (raw === null) return { ...unknown, known: true };
	if (!Array.isArray(raw)) return unknown;
	const managed = new Set<string>();
	const other = new Set<string>();
	let exitNode = false;
	for (const value of raw) {
		if (typeof value === "string" && DEFAULT_ROUTES.has(value)) {
			exitNode = true;
			continue;
		}
		if (typeof value === "string" && value.includes("/")) {
			const normalized = normalizeAdvertiseRoute(value);
			if (normalized.ok && normalized.cidr === value) {
				if (managed.has(value)) continue;
				if (managed.size < MAX_MANAGED) {
					managed.add(value);
					continue;
				}
			}
		}
		const text =
			typeof value === "string"
				? value
				: (JSON.stringify(value) ?? String(value));
		if (other.size < MAX_OTHER) other.add(plainLine(text).slice(0, 100));
	}
	return { known: true, managed: [...managed], other: [...other], exitNode };
}

// ---- private DNS (1b.3a; LAN mode by 2b.4) --------------------------------------------------------------------------

/** The two dnsmasq instances: one on the Tailscale address, one on the LAN address (2b.4). */
export const DnsMode = z.enum(["tailscale", "lan"]);
export type DnsMode = z.infer<typeof DnsMode>;

/** `setting` key `dns`. LAN settings are written by 2b.4; the Tailscale instance only needs `enabled`. */
export const DnsInstanceSettings = z.strictObject({
	tailscale: z.strictObject({ enabled: z.boolean() }),
	lan: z.strictObject({
		enabled: z.boolean(),
		upstreams: z.array(z.union([z.ipv4(), z.ipv6()])).max(4),
		publicWildcard: z.boolean(),
	}),
});
export type DnsInstanceSettings = z.infer<typeof DnsInstanceSettings>;

export const DEFAULT_DNS_SETTINGS: DnsInstanceSettings = {
	tailscale: { enabled: false },
	lan: { enabled: false, upstreams: [], publicWildcard: false },
};

export const DnsInstanceStatus = z.strictObject({
	enabled: z.boolean(),
	/** The systemd unit is running. */
	active: z.boolean(),
	/** The address the instance listens on (null while it has none, or it is off). */
	listen: z.string().nullable(),
	/** What the zone answers (the same address in Tailscale mode). */
	answer: z.string().nullable(),
	message: z.string().nullable(),
});
export type DnsInstanceStatus = z.infer<typeof DnsInstanceStatus>;

export const VerifyCheck = z.strictObject({
	id: z.string(),
	label: z.string(),
	state: z.enum(["pass", "warn", "fail", "skipped"]),
	detail: z.string(),
	/** What the owner does about a warn or a fail; null when there is nothing to do. */
	fix: z.string().nullable(),
});
export type VerifyCheck = z.infer<typeof VerifyCheck>;

export const VerifyResult = z.strictObject({
	mode: DnsMode,
	at: z.number().int().nonnegative(),
	checks: z.array(VerifyCheck),
});
export type VerifyResult = z.infer<typeof VerifyResult>;

export const DnsSetEnabledInput = z.strictObject({
	mode: DnsMode,
	enabled: z.boolean(),
});
export type DnsSetEnabledInput = z.infer<typeof DnsSetEnabledInput>;

// ---- LAN mode (2b.4) ------------------------------------------------------------------------------------------------

/**
 * An address the LAN instance forwards other names to: an IPv4 or IPv6 literal (no zone id: `%` is refused by zod), not
 * the unspecified address, not loopback, not multicast, not link-local. Refusing "this host" and the loopback also keeps
 * a resolver that points back at neo (a loop) out of the list; the host's own addresses are checked by the service.
 */
export function isForwardable(address: string): boolean {
	if (z.ipv4().safeParse(address).success) {
		const [a = 0, b = 0] = address.split(".").map(Number);
		return !(a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224);
	}
	if (z.ipv6().safeParse(address).success) {
		const lower = address.toLowerCase();
		return !(
			lower === "::" ||
			lower === "::1" ||
			/^fe[89ab]/.test(lower) ||
			lower.startsWith("ff") ||
			lower.startsWith("::ffff:")
		);
	}
	return false;
}

export const DnsUpstream = z
	.union([z.ipv4(), z.ipv6()])
	.refine(isForwardable, "That is not an address a resolver can be reached at");
export type DnsUpstream = z.infer<typeof DnsUpstream>;

/** What the LAN instance has besides its switch: the configured upstreams (empty = the defaults) and the fallback. */
export const DnsLanSettings = z.strictObject({
	/** The upstreams the owner set; empty means "the host's own resolvers" (what `effective` shows). */
	upstreams: z.array(DnsUpstream).max(4),
	/** The upstreams in use right now (configured, else the host's resolvers, else public ones). */
	effective: z.array(DnsUpstream).max(4),
	/** `*.<zone>` is a public A record for the LAN address at Cloudflare and the LAN instance is off. */
	publicWildcard: z.boolean(),
});
export type DnsLanSettings = z.infer<typeof DnsLanSettings>;

export const DnsLanUpdateInput = z.strictObject({
	upstreams: z.array(DnsUpstream).max(4),
});
export type DnsLanUpdateInput = z.infer<typeof DnsLanUpdateInput>;

export const DnsPublicWildcardInput = z.strictObject({ enabled: z.boolean() });
export type DnsPublicWildcardInput = z.infer<typeof DnsPublicWildcardInput>;

/** Router guides: UniFi (UCG) is the default page, "generic" the fallback (D7). */
export const RouterKind = z.enum(["unifi", "generic"]);
export type RouterKind = z.infer<typeof RouterKind>;

/** One step of a router guide. `body` and `caution` are plain text: the browser renders them as text, never as markup. */
export const GuideStep = z.strictObject({
	title: z.string().max(200),
	body: z.string().max(1500),
	/** Values the owner copies into the router (zone, LAN address, router address). */
	values: z.array(
		z.strictObject({ label: z.string().max(80), value: z.string().max(253) }),
	),
	caution: z.string().max(1000).nullable(),
});
export type GuideStep = z.infer<typeof GuideStep>;

export const RouterGuideInput = z.strictObject({ kind: RouterKind });
export type RouterGuideInput = z.infer<typeof RouterGuideInput>;

export const DnsStatus = z.strictObject({
	tailscale: DnsInstanceStatus,
	lan: DnsInstanceStatus,
	/** Upstreams and the public wildcard of the LAN instance. */
	lanSettings: DnsLanSettings,
});
export type DnsStatus = z.infer<typeof DnsStatus>;

/** A private IPv4 address (10/8, 172.16/12, 192.168/16). */
export function isPrivateIpv4(address: string): boolean {
	if (!z.ipv4().safeParse(address).success) return false;
	const [a = 0, b = 0] = address.split(".").map(Number);
	return (
		a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
	);
}

/** A private address of either family: RFC 1918 IPv4, or IPv6 unique-local (fc00::/7). */
export function isPrivateAddress(address: string): boolean {
	return (
		isPrivateIpv4(address) ||
		(z.ipv6().safeParse(address).success && /^f[cd]/i.test(address))
	);
}
