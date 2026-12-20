import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";
import type { Network } from "@neo/shared";
import { unmapAddress } from "../terminal/transport.js";

// The networks and the limit on extra ranges are shared with the web (`@neo/shared` access.ts).
export { MAX_EXTRA_LAN, NETWORKS, type Network } from "@neo/shared";

type Family = "ipv4" | "ipv6";

const familyOf = (address: string): Family | null => {
	const kind = isIP(address);
	return kind === 4 ? "ipv4" : kind === 6 ? "ipv6" : null;
};

/** `ip/len` with a real address and a prefix that fits its family, or null. */
export function parseCidr(
	cidr: string,
): { net: string; prefix: number; family: Family } | null {
	const m = /^([0-9a-fA-F:.]+)\/(\d{1,3})$/.exec(cidr);
	if (!m) return null;
	const net = m[1] as string;
	const family = familyOf(net);
	if (!family) return null;
	const prefix = Number(m[2]);
	if (prefix > (family === "ipv4" ? 32 : 128)) return null;
	return { net, prefix, family };
}

export const isValidCidr = (cidr: string): boolean => parseCidr(cidr) !== null;

function listOf(cidrs: readonly string[]): BlockList {
	const list = new BlockList();
	for (const cidr of cidrs) {
		const parsed = parseCidr(cidr);
		if (parsed) list.addSubnet(parsed.net, parsed.prefix, parsed.family);
	}
	return list;
}

// 100.64.0.0/10 (carrier-grade NAT, which Tailscale uses) and Tailscale's IPv6 range.
const TAILSCALE = listOf(["100.64.0.0/10", "fd7a:115c:a1e0::/48"]);
// Loopback and IPv6 link-local: always the LAN (a shell on the host itself, an `ssh -L` tunnel).
const ALWAYS_LAN = listOf(["127.0.0.0/8", "::1/128", "fe80::/10"]);

/**
 * The network a request comes from. `ip` is the client address (`Context.ip`); the tunnel listener's requests are the Internet
 * whatever address they carry. Anything not known is the Internet: an address that cannot be read, another private range.
 */
export function networkOf(input: {
	ip: string | undefined;
	ingress: "main" | "tunnel";
	lanCidr: string | null;
	extraLan: readonly string[];
}): Network {
	if (input.ingress === "tunnel") return "internet";
	if (input.ip === undefined) return "internet";
	const address = unmapAddress(input.ip.trim()).toLowerCase();
	const family = familyOf(address);
	if (!family) return "internet";
	if (TAILSCALE.check(address, family)) return "tailscale";
	if (ALWAYS_LAN.check(address, family)) return "lan";
	const ranges = input.lanCidr
		? [input.lanCidr, ...input.extraLan]
		: input.extraLan;
	if (listOf(ranges).check(address, family)) return "lan";
	return "internet";
}

/**
 * The network of an incoming request (HTTP or the upgrade of a WebSocket), the same classification `contextFor` makes. Every route
 * that looks a session up itself takes this next to `auth`, because a session only counts on the network it was made on.
 */
export type NetworkOfRequest = (request: IncomingMessage) => Network;
