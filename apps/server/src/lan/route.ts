export interface DefaultRoute {
	iface: string;
	gateway: string;
}

const RTF_UP = 0x1;
const RTF_GATEWAY = 0x2;

/** `/proc/net/route` prints an address as the hex of a little-endian 32-bit number: `0101A8C0` is 192.168.1.1. */
function dotted(hex: string): string {
	const n = Number.parseInt(hex, 16);
	return `${n & 255}.${(n >>> 8) & 255}.${(n >>> 16) & 255}.${n >>> 24}`;
}

/** The default route of `/proc/net/route` text (destination and mask 00000000, up, via a gateway); the lowest metric wins. */
export function defaultRoute(text: string): DefaultRoute | null {
	let best: (DefaultRoute & { metric: number }) | null = null;
	for (const line of text.split("\n").slice(1)) {
		const [iface, destination, gateway, flags, , , metric, mask] = line
			.trim()
			.split(/\s+/);
		if (!iface || destination !== "00000000" || mask !== "00000000") continue;
		if (!gateway || !/^[0-9A-Fa-f]{8}$/.test(gateway)) continue;
		if (gateway === "00000000") continue;
		const f = Number.parseInt(flags ?? "", 16);
		if ((f & (RTF_UP | RTF_GATEWAY)) !== (RTF_UP | RTF_GATEWAY)) continue;
		const m = Number(metric);
		if (!Number.isFinite(m)) continue;
		if (best === null || m < best.metric)
			best = { iface, gateway: dotted(gateway), metric: m };
	}
	return best ? { iface: best.iface, gateway: best.gateway } : null;
}
