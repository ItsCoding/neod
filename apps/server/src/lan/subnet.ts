import { isIPv4 } from "node:net";
import type { LanInterface } from "@neo/host";

export interface LanInfo {
	iface: string;
	address: string;
	prefix: number;
	network: string;
	broadcast: string;
}

/** The longest-prefix limit of a sweep: shorter than /22 is more than 1024 addresses. */
export const MIN_SWEEP_PREFIX = 22;
/** The bridge of the LAN on a neo host; any other host uses the interface of its default route. */
const LAN_BRIDGE = "br0";

export function ipToInt(ip: string): number {
	const [a = 0, b = 0, c = 0, d = 0] = ip.split(".").map(Number);
	return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

export function intToIp(n: number): string {
	return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
}

const maskOf = (prefix: number) =>
	prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;

/** The LAN: `br0` when there is one, else the interface of the default route; null when neither has an IPv4 address. */
export function lanOf(
	interfaces: LanInterface[],
	route: { iface: string } | null,
): LanInfo | null {
	const chosen =
		interfaces.find((i) => i.name === LAN_BRIDGE) ??
		(route ? interfaces.find((i) => i.name === route.iface) : undefined);
	if (
		!chosen ||
		!isIPv4(chosen.address) ||
		chosen.prefix < 0 ||
		chosen.prefix > 32
	)
		return null;
	const mask = maskOf(chosen.prefix);
	const network = (ipToInt(chosen.address) & mask) >>> 0;
	const broadcast = (network | (~mask >>> 0)) >>> 0;
	return {
		iface: chosen.name,
		address: chosen.address,
		prefix: chosen.prefix,
		network: intToIp(network),
		broadcast: intToIp(broadcast),
	};
}

/** 10/8, 172.16/12 and 192.168/16. */
export function isPrivateRange(ip: string): boolean {
	const n = ipToInt(ip);
	return n >>> 24 === 10 || n >>> 20 === 0xac1 || n >>> 16 === 0xc0a8;
}

/** Why the LAN is not swept, or null when it may be. Devices are still learned from the ARP table either way. */
export function sweepRefusal(lan: LanInfo): string | null {
	if (lan.prefix < MIN_SWEEP_PREFIX)
		return `The LAN is larger than /${MIN_SWEEP_PREFIX} (${lan.address}/${lan.prefix}), so neod does not sweep it. Devices are still found from the ARP table and Traffic.`;
	if (!isPrivateRange(lan.address))
		return `The LAN address ${lan.address} is not a private range (10/8, 172.16/12, 192.168/16), so neod does not sweep it.`;
	return null;
}

/** Every host address of the LAN except the network, the broadcast address and neo's own, ascending. */
export function sweepTargets(lan: LanInfo): string[] {
	const first = ipToInt(lan.network) + 1;
	const last = ipToInt(lan.broadcast) - 1;
	const own = ipToInt(lan.address);
	const out: string[] = [];
	for (let n = first; n <= last; n++) if (n !== own) out.push(intToIp(n));
	return out;
}
