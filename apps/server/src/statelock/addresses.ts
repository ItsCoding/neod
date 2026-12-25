// Which addresses a lock page may listen on, shared by the lock page of the state lock (web.ts) and the one of the unlock environment
// (../preboot/page-server.ts). Node built-ins only: it is copied into the initramfs image.

import type { NetworkInterfaceInfo } from "node:os";

/** The interface of the default route in /proc/net/route text (lowest metric), or null. */
export function defaultRouteInterface(routeText: string): string | null {
	let best: { iface: string; metric: number } | null = null;
	for (const line of routeText.split("\n").slice(1)) {
		const f = line.trim().split(/\s+/);
		if (f.length < 8) continue;
		const [iface, dest, , flags, , , metric, mask] = f;
		if (dest !== "00000000" || mask !== "00000000") continue;
		const up = (Number.parseInt(flags as string, 16) & 1) === 1;
		if (!up) continue;
		const m = Number(metric);
		if (!best || m < best.metric) best = { iface: iface as string, metric: m };
	}
	return best?.iface ?? null;
}

export const isWildcard = (a: string) =>
	a === "0.0.0.0" || a === "::" || a === "::0" || a === "";
export const isLoopback = (a: string) => a === "::1" || a.startsWith("127.");
const isLinkLocalV6 = (a: string) => /^fe[89ab]/i.test(a);

/**
 * The addresses the lock page may listen on: the IPv4 address of the default-route interface (the LAN) and the IPv4 and
 * (non link-local) IPv6 addresses of tailscale0. Never a wildcard, never loopback. With the default route via tailscale0 (an exit node)
 * there is no LAN address: only tailscale0 listens then (known edge case, review M10; the LAN stays reachable by ssh).
 */
export function resolveListenAddresses(
	interfaces: Record<string, NetworkInterfaceInfo[] | undefined>,
	routeText: string,
): string[] {
	const out: string[] = [];
	const add = (a: string) => {
		if (isWildcard(a) || isLoopback(a) || isLinkLocalV6(a)) return;
		if (!out.includes(a)) out.push(a);
	};
	const lan = defaultRouteInterface(routeText);
	if (lan && lan !== "tailscale0") {
		for (const i of interfaces[lan] ?? [])
			if (i.family === "IPv4" && !i.internal) add(i.address);
	}
	for (const i of interfaces.tailscale0 ?? []) add(i.address);
	return out;
}
