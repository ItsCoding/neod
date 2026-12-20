import { readFile } from "node:fs/promises";
import { isIP, isIPv4 } from "node:net";
import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";
import type { HostAddresses, TailscaleDriver } from "../ports.js";

type Interfaces = Record<string, NetworkInterfaceInfo[] | undefined>;

export interface RealAddressesOptions {
	tailscale: TailscaleDriver;
	/** Default `os.networkInterfaces`. */
	interfaces?: () => Interfaces;
	/** The text of `/proc/net/route`. */
	routes?: () => Promise<string>;
	/** The text of `/etc/resolv.conf`. */
	resolvConf?: () => Promise<string>;
}

const readRoutes = () => readFile("/proc/net/route", "utf8");
const readResolvConf = () => readFile("/etc/resolv.conf", "utf8");

/** The interface of the default route in `/proc/net/route` text (destination and mask 00000000, the lowest metric). */
export function defaultRouteInterface(routeText: string): string | null {
	let best: { name: string; metric: number } | null = null;
	for (const line of routeText.split("\n").slice(1)) {
		const [name, destination, , flags, , , metric, mask] = line
			.trim()
			.split(/\s+/);
		if (!name || destination !== "00000000" || mask !== "00000000") continue;
		// RTF_UP = 1, RTF_GATEWAY = 2
		if ((Number.parseInt(flags ?? "0", 16) & 3) !== 3) continue;
		const m = Number(metric);
		if (best === null || m < best.metric) best = { name, metric: m };
	}
	return best?.name ?? null;
}

/** The gateway of the default route (lowest metric) in `/proc/net/route` text; the address is stored little-endian hex. */
export function defaultRouteGateway(routeText: string): string | null {
	let best: { gateway: string; metric: number } | null = null;
	for (const line of routeText.split("\n").slice(1)) {
		const [, destination, gateway, flags, , , metric, mask] = line
			.trim()
			.split(/\s+/);
		if (!gateway || destination !== "00000000" || mask !== "00000000") continue;
		if ((Number.parseInt(flags ?? "0", 16) & 3) !== 3) continue;
		if (!/^[0-9A-Fa-f]{8}$/.test(gateway) || gateway === "00000000") continue;
		const m = Number(metric);
		if (best === null || m < best.metric) {
			const n = Number.parseInt(gateway, 16);
			best = {
				gateway: `${n & 255}.${(n >>> 8) & 255}.${(n >>> 16) & 255}.${n >>> 24}`,
				metric: m,
			};
		}
	}
	return best?.gateway ?? null;
}

/** The `nameserver` lines of resolv.conf text: IP literals only, at most 8, no zone ids. */
export function parseResolvConf(text: string): string[] {
	const out: string[] = [];
	for (const line of text.split("\n")) {
		const m = /^\s*nameserver\s+(\S+)\s*(?:#.*)?$/.exec(line);
		const address = m?.[1];
		if (address && isIP(address) !== 0 && !address.includes("%"))
			out.push(address);
		if (out.length >= 8) break;
	}
	return out;
}

/** The network address of `cidr` (`192.168.1.5/24` is `192.168.1.0/24`). */
export function networkOf(cidr: string): string | null {
	const [address, bitsText] = cidr.split("/");
	const bits = Number(bitsText);
	if (
		!address ||
		!isIPv4(address) ||
		!Number.isInteger(bits) ||
		bits < 0 ||
		bits > 32
	)
		return null;
	const parts = address.split(".").map(Number);
	const value =
		(((parts[0] ?? 0) << 24) |
			((parts[1] ?? 0) << 16) |
			((parts[2] ?? 0) << 8) |
			(parts[3] ?? 0)) >>>
		0;
	const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
	const net = (value & mask) >>> 0;
	return `${net >>> 24}.${(net >>> 16) & 255}.${(net >>> 8) & 255}.${net & 255}/${bits}`;
}

/**
 * The LAN address is the IPv4 of the bridge `br0` when there is one, else of the interface of the default route; the
 * Tailscale address comes from the Tailscale driver (it is null while the daemon is not running).
 */
export function createRealAddresses(opts: RealAddressesOptions): HostAddresses {
	const interfaces = opts.interfaces ?? (() => networkInterfaces());
	const routes = opts.routes ?? readRoutes;
	const resolvConf = opts.resolvConf ?? readResolvConf;

	const lanInfo = async (): Promise<NetworkInterfaceInfo | null> => {
		const all = interfaces();
		const pick = (name: string | null) =>
			name === null
				? undefined
				: all[name]?.find((i) => i.family === "IPv4" && !i.internal);
		const bridge = pick("br0");
		if (bridge) return bridge;
		let route = "";
		try {
			route = await routes();
		} catch {
			// no /proc (a Mac): no LAN address
		}
		return pick(defaultRouteInterface(route)) ?? null;
	};

	return {
		async lan() {
			return (await lanInfo())?.address ?? null;
		},
		async lanCidr() {
			const info = await lanInfo();
			return info?.cidr ? networkOf(info.cidr) : null;
		},
		async tailscale() {
			const status = await opts.tailscale.status();
			return status.backend === "running" ? status.ipv4 : null;
		},
		async localNetworks() {
			const out: Array<{ name: string; cidr: string }> = [];
			for (const [name, infos] of Object.entries(interfaces())) {
				if (name === "lo" || name.startsWith("tailscale")) continue;
				for (const info of infos ?? []) {
					if (info.family !== "IPv4" || info.internal || !info.cidr) continue;
					const cidr = networkOf(info.cidr);
					if (cidr) out.push({ name, cidr });
				}
			}
			return out.slice(0, 20);
		},
		async router() {
			try {
				return defaultRouteGateway(await routes());
			} catch {
				return null;
			}
		},
		async resolvers() {
			try {
				return parseResolvConf(await resolvConf());
			} catch {
				return [];
			}
		},
	};
}
