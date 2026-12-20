import { isIP } from "node:net";
import type { FlowScope } from "@neo/shared";

// Which kind of address a flow's other end is: the internet, the LAN, the tailnet, a container, or the host itself. A flow
// through the Cloudflare tunnel is told apart by the attribution (it is the hop from cloudflared to Caddy on loopback), not
// by the address.

export type IpClass =
	| "loopback"
	| "linklocal"
	| "private"
	| "tailscale"
	| "multicast"
	| "unspecified"
	| "public";

/** The 16 bytes of an IPv6 address, or null when `ip` is not one. */
export function ipv6Bytes(ip: string): number[] | null {
	if (isIP(ip) !== 6) return null;
	// an embedded IPv4 tail (::ffff:1.2.3.4) becomes two groups
	let text = ip;
	const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
	if (dotted) {
		const [a = 0, b = 0, c = 0, d = 0] = dotted.slice(1).map(Number);
		text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
	}
	const [head = "", tail] = text.split("::");
	const groups = (s: string) => (s === "" ? [] : s.split(":"));
	const a = groups(head);
	const b = tail === undefined ? [] : groups(tail);
	const missing = 8 - a.length - b.length;
	if (tail === undefined ? a.length !== 8 : missing < 0) return null;
	const all =
		tail === undefined ? a : [...a, ...Array(missing).fill("0"), ...b];
	const out: number[] = [];
	for (const g of all) {
		const n = Number.parseInt(g, 16);
		if (!(n >= 0 && n <= 0xffff)) return null;
		out.push(n >> 8, n & 0xff);
	}
	return out;
}

/** The four octets of an IPv4 address (or of a mapped IPv6 one), or null. */
export function ipv4Octets(
	ip: string,
): [number, number, number, number] | null {
	if (isIP(ip) === 4) {
		const p = ip.split(".").map(Number);
		return [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0, p[3] ?? 0];
	}
	const b = ipv6Bytes(ip);
	if (
		b &&
		b.slice(0, 10).every((x) => x === 0) &&
		b[10] === 0xff &&
		b[11] === 0xff
	)
		return [b[12] ?? 0, b[13] ?? 0, b[14] ?? 0, b[15] ?? 0];
	return null;
}

export function classifyIp(ip: string): IpClass {
	const v4 = ipv4Octets(ip);
	if (v4) {
		const [a, b] = v4;
		if (a === 0) return "unspecified";
		if (a === 127) return "loopback";
		if (a === 10) return "private";
		if (a === 172 && b >= 16 && b <= 31) return "private";
		if (a === 192 && b === 168) return "private";
		if (a === 169 && b === 254) return "linklocal";
		// 100.64.0.0/10: carrier-grade NAT space, which Tailscale uses for its addresses
		if (a === 100 && b >= 64 && b <= 127) return "tailscale";
		if (a >= 224 && a <= 239) return "multicast";
		if (a >= 240) return "unspecified";
		return "public";
	}
	const b = ipv6Bytes(ip);
	if (!b) return "unspecified";
	if (b.every((x) => x === 0)) return "unspecified";
	if (b.slice(0, 15).every((x) => x === 0) && b[15] === 1) return "loopback";
	if (b[0] === 0xff) return "multicast";
	if (b[0] === 0xfe && ((b[1] ?? 0) & 0xc0) === 0x80) return "linklocal";
	// fd7a:115c:a1e0::/48 is the tailnet's
	if (
		b[0] === 0xfd &&
		b[1] === 0x7a &&
		b[2] === 0x11 &&
		b[3] === 0x5c &&
		b[4] === 0xa1 &&
		b[5] === 0xe0
	)
		return "tailscale";
	if (((b[0] ?? 0) & 0xfe) === 0xfc) return "private";
	return "public";
}

/**
 * Whether `ip` is inside `cidr` (`address/length`, as `os.networkInterfaces()` gives it), v4 or v6. A prefix too short to mean
 * "this network" (under /8 for v4, under /32 for v6) matches nothing, so a misread interface cannot make the internet "LAN".
 */
export function inPrefix(ip: string, cidr: string): boolean {
	const [addr = "", lenText = ""] = cidr.split("/");
	const len = Number(lenText);
	const bytesOf = (a: string): number[] | null => {
		if (isIP(a) === 4) return a.split(".").map(Number);
		return ipv6Bytes(a);
	};
	const prefix = bytesOf(addr);
	const probe = bytesOf(ip);
	if (!prefix || !probe || prefix.length !== probe.length) return false;
	if (!Number.isInteger(len) || len > prefix.length * 8) return false;
	if (len < (prefix.length === 4 ? 8 : 32)) return false;
	for (let i = 0; i < Math.floor(len / 8); i++)
		if (prefix[i] !== probe[i]) return false;
	const rest = len % 8;
	if (rest === 0) return true;
	const mask = (0xff << (8 - rest)) & 0xff;
	const at = Math.floor(len / 8);
	return ((prefix[at] ?? 0) & mask) === ((probe[at] ?? 0) & mask);
}

/** Whether a GeoIP lookup makes sense for this address. */
export const isLocatable = (ip: string): boolean => classifyIp(ip) === "public";

export interface ScopeContext {
	/** An address of this host (its LAN address, br0, a Docker gateway, the tailnet address). */
	isHostIp(ip: string): boolean;
	/** An address of a container, or inside a Docker network. */
	isContainerIp(ip: string): boolean;
	/** An address inside a network of this host's interfaces (a global IPv6 address of a LAN device is still the LAN). */
	isLanIp?(ip: string): boolean;
}

/** The scope of the peer address of a flow (the tunnel scope is decided by the attribution, which knows the hop). */
export function scopeOf(ip: string, ctx: ScopeContext): FlowScope {
	const c = classifyIp(ip);
	if (c === "loopback" || ctx.isHostIp(ip)) return "host";
	if (ctx.isContainerIp(ip)) return "container";
	if (c === "tailscale") return "tailscale";
	if (c === "private" || c === "linklocal" || c === "multicast") return "lan";
	if (ctx.isLanIp?.(ip)) return "lan";
	return "internet";
}
