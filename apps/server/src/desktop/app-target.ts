import { resolve4 as dnsResolve4 } from "node:dns/promises";
import type { NetworkRecord } from "@neo/host";
import {
	type AttentionItem,
	isPrivateIpv4,
	NeoError,
	type RouteUpstream,
	requireTcpUpstream,
} from "@neo/shared";
import type { GatewayService } from "../gateway/service.js";

// 9.11: a custom app on the owner's LAN gets a gateway route (owner kind `app`). Everything neo does with the target is
// SSRF-relevant: Caddy, and neo's own probes, connect to an address the owner typed. The check is a pure function over an
// IPv4 literal and a description of what this host is attached to; the resolution of a name happens once, on the server,
// and the route stores only the pinned literal (Caddy never resolves, DNS rebinding cannot move the target).

/**
 * Addresses of cloud metadata services and their kin. Refused first, so a later widening of the allow list can never let
 * one through. (None of them is an RFC 1918 address today except by mistake of a future edit; that is the point.)
 */
export const METADATA_ADDRESSES: readonly string[] = [
	"169.254.169.254", // AWS, GCP, Azure, OpenStack, DigitalOcean ...
	"169.254.170.2", // AWS ECS task metadata
	"169.254.169.123", // AWS time sync
	"169.254.169.253", // AWS DNS
	"100.100.100.200", // Alibaba Cloud
	"192.0.0.192", // Oracle Cloud
	"168.63.129.16", // Azure wire server
];

export type AttachedKind = "lan" | "docker" | "libvirt";

/** A network this host is attached to: its CIDR and what kind of network it is. */
export interface AttachedNet {
	cidr: string;
	kind: AttachedKind;
	name: string;
}

export interface AppTargetContext {
	/** Every IPv4 address of this host's interfaces (LAN, br0, docker0, virbr0, Tailscale ...). */
	ownAddresses: () => readonly string[];
	/** The networks this host is attached to, from its interfaces and from Docker. */
	attached: () => readonly AttachedNet[];
}

const toInt = (ip: string): number => {
	const [a = 0, b = 0, c = 0, d = 0] = ip.split(".").map(Number);
	return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
};

/** Network and broadcast address of an IPv4 CIDR, or null when it is not one. */
function cidrRange(cidr: string): { first: number; last: number } | null {
	const [base, bits] = cidr.split("/");
	const length = Number(bits);
	if (
		!base ||
		!Number.isInteger(length) ||
		length < 0 ||
		length > 32 ||
		!/^\d{1,3}(\.\d{1,3}){3}$/.test(base)
	)
		return null;
	const size = 2 ** (32 - length);
	const first = Math.floor(toInt(base) / size) * size;
	return { first, last: first + size - 1 };
}

export const inCidrRange = (ip: string, cidr: string): boolean => {
	const range = cidrRange(cidr);
	if (!range) return false;
	const n = toInt(ip);
	return n >= range.first && n <= range.last;
};

const PRIVATE_HINT =
	"Only addresses in your home network can be routed: 10.x.x.x, 172.16-31.x.x or 192.168.x.x";

/**
 * Throws a NeoError INVALID with the reason (in plain words, the dialog shows it) unless `ip` is a device on the owner's
 * LAN: a private IPv4 address that is not this host, not a network of this host that neo owns (Docker, libvirt), and not
 * a network or broadcast address.
 */
export function checkAppTarget(ip: string, ctx: AppTargetContext): void {
	const refuse = (why: string) => new NeoError("INVALID", why);
	// Strictly an IPv4 literal of four decimal octets: no leading zeros (inet_aton reads them as octal), no shorthand.
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
	if (
		!m ||
		m
			.slice(1)
			.some((o) => Number(o) > 255 || (o.length > 1 && o.startsWith("0")))
	)
		throw refuse("That is not an IPv4 address");
	if (METADATA_ADDRESSES.includes(ip))
		throw refuse("That is a cloud metadata address");
	if (!isPrivateIpv4(ip)) throw refuse(PRIVATE_HINT);
	if (ctx.ownAddresses().includes(ip))
		throw refuse("That address belongs to this host");
	for (const net of ctx.attached()) {
		if (!inCidrRange(ip, net.cidr)) continue;
		if (net.kind === "docker")
			throw refuse(
				"That is a Docker network on this host: publish the stack instead",
			);
		if (net.kind === "libvirt")
			throw refuse(
				"That is a virtual machine network: use the machine's web address",
			);
		const range = cidrRange(net.cidr);
		const n = toInt(ip);
		if (range && (n === range.first || n === range.last))
			throw refuse(
				"That is the network or broadcast address of a network this host is on",
			);
	}
}

export interface ResolvedAppTarget {
	/** The pinned IPv4 literal: the only thing the route stores. */
	ip: string;
	port: number;
	scheme: "http" | "https";
	/** The host part of the URL as typed (an IPv4 literal or a name), for display. */
	hostname: string;
	/** `hostname` was a name: every address it resolved to (all passed the check); `ip` is the first in sorted order. */
	resolved: string[] | null;
}

const NAME =
	/^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** Parses the URL of a custom app: http or https, no credentials, an IPv4 literal or a name; IPv6 is refused in v1. */
export function parseAppUrl(text: string): {
	scheme: "http" | "https";
	hostname: string;
	port: number;
	literal: boolean;
} {
	const refuse = (why: string) => new NeoError("INVALID", why);
	if (text.length > 2048) throw refuse("That address is too long");
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		throw refuse("That is not a web address");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:")
		throw refuse("Only http:// and https:// addresses can be routed");
	if (url.username || url.password)
		throw refuse("An address with a user name or password cannot be routed");
	const hostname = url.hostname.toLowerCase();
	if (hostname.startsWith("["))
		throw refuse("IPv6 addresses cannot be routed yet");
	// WHATWG parsing turns `0x7f.1`, `2130706433` and `127.1` into the dotted form, so what is checked is what is dialled.
	const literal = /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
	if (!literal && !NAME.test(hostname))
		throw refuse("That host name is not valid");
	if (!literal && /^[0-9.]+$/.test(hostname))
		throw refuse("That is not an IPv4 address");
	const scheme = url.protocol === "https:" ? "https" : "http";
	const port = url.port ? Number(url.port) : scheme === "https" ? 443 : 80;
	return { scheme, hostname, port, literal };
}

export interface AppTargetsDeps {
	ownAddresses: () => readonly string[];
	/** The interfaces of this host (`os.networkInterfaces()` flattened: name, IPv4 address, CIDR). */
	interfaces: () => readonly { name: string; address: string; cidr: string }[];
	/** Docker's networks, for every subnet Docker owns (including the ones no interface shows yet). */
	docker?: { networks(): Promise<NetworkRecord[]> };
	/** `NEO_DOCKER_PROXY_SUBNET` and `NEO_DOCKER_LAN_SUBNET`: neo's own Docker networks. */
	proxySubnet?: string;
	lanSubnet?: string;
	/** `NEO_DOCKER_POOL`: the address pool Docker draws stack networks from. */
	dockerPool?: string;
	/**
	 * Whether custom apps may be served at all (the `desktop` feature). While it answers false the policy for owner kind
	 * `app` refuses every upstream, so the stored routes take the gateway's disabled-route path: not served, shown in the
	 * attention list, and back when the feature returns. Default: always on.
	 */
	enabled?: () => boolean;
	/** Default `dns.promises.resolve4`. */
	resolve4?: (name: string) => Promise<string[]>;
	/** Default 3 s. */
	timeoutMs?: number;
	log?: { warn(o: object, m: string): void };
}

/** Docker's default bridge: always Docker's, whether or not an interface shows it. */
const DOCKER_DEFAULT_BRIDGE = "172.17.0.0/16";

export function kindOfInterface(name: string): AttachedKind {
	if (/^(docker|br-)/.test(name)) return "docker";
	if (/^virbr/.test(name)) return "libvirt";
	return "lan";
}

/**
 * The target check with the live picture of this host. `check` is synchronous (it is the gateway's upstream policy for
 * owner kind `app`) and reads the last snapshot; `refresh` re-reads the interfaces and Docker's networks and runs before
 * every resolution and before the gateway's periodic re-check of the app routes.
 */
export class AppTargets {
	private nets: AttachedNet[] = [];
	private stopped = false;

	constructor(private readonly d: AppTargetsDeps) {
		this.nets = this.fromInterfaces([]);
	}

	private fromInterfaces(dockerNets: AttachedNet[]): AttachedNet[] {
		const out: AttachedNet[] = [
			{ cidr: DOCKER_DEFAULT_BRIDGE, kind: "docker", name: "docker0" },
			...dockerNets,
		];
		for (const [name, cidr] of [
			["neo-proxy", this.d.proxySubnet],
			["neo-lan", this.d.lanSubnet],
			["docker pool", this.d.dockerPool],
		] as const)
			if (cidr && cidrRange(cidr)) out.push({ cidr, kind: "docker", name });
		for (const i of this.d.interfaces()) {
			if (!cidrRange(i.cidr)) continue;
			out.push({ cidr: i.cidr, kind: kindOfInterface(i.name), name: i.name });
		}
		return out;
	}

	/** Re-reads the interfaces and Docker's networks; a failure keeps the last Docker picture (the check stays strict). */
	async refresh(): Promise<void> {
		let dockerNets: AttachedNet[] | undefined;
		if (this.d.docker) {
			try {
				dockerNets = (await this.d.docker.networks()).flatMap((net) =>
					net.subnets
						.filter((s) => cidrRange(s.subnet))
						.map((s) => ({
							cidr: s.subnet,
							kind: "docker" as const,
							name: `docker:${net.name}`,
						})),
				);
			} catch (error) {
				this.d.log?.warn(
					{ err: error instanceof Error ? error.message : String(error) },
					"app target check: Docker's networks could not be read, using the last list",
				);
			}
		}
		// The last list is read now, not before asking: a read that fails late must not undo one that answered in between.
		dockerNets ??= this.nets.filter(
			(n) => n.kind === "docker" && n.name.startsWith("docker:"),
		);
		if (!this.stopped) this.nets = this.fromInterfaces(dockerNets);
	}

	/** The gateway's upstream policy for owner kind `app`. */
	check(ip: string): void {
		checkAppTarget(ip, {
			ownAddresses: this.d.ownAddresses,
			attached: () => this.nets,
		});
	}

	/**
	 * The URL of a custom app to the pinned target. A name is resolved once (`resolve4`, 3 s); every address it gives
	 * must pass the check (a name that also resolves to a public or host address is refused), the first in sorted order
	 * is pinned. Nothing is stored here: the caller puts the route with `ip`.
	 */
	async resolve(text: string): Promise<ResolvedAppTarget> {
		const parsed = parseAppUrl(text);
		await this.refresh();
		if (parsed.literal) {
			this.check(parsed.hostname);
			return {
				ip: parsed.hostname,
				port: parsed.port,
				scheme: parsed.scheme,
				hostname: parsed.hostname,
				resolved: null,
			};
		}
		const answers = await this.lookup(parsed.hostname);
		if (answers.length === 0)
			throw new NeoError(
				"INVALID",
				"That name does not resolve to an IPv4 address",
			);
		const sorted = [...new Set(answers)].sort((a, b) => toInt(a) - toInt(b));
		for (const ip of sorted) this.check(ip);
		return {
			ip: sorted[0] as string,
			port: parsed.port,
			scheme: parsed.scheme,
			hostname: parsed.hostname,
			resolved: sorted,
		};
	}

	private async lookup(name: string): Promise<string[]> {
		const resolve4 = this.d.resolve4 ?? ((n: string) => dnsResolve4(n));
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				resolve4(name),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() =>
							reject(
								new NeoError("INVALID", "The name did not resolve in time"),
							),
						this.d.timeoutMs ?? 3000,
					);
				}),
			]);
		} catch (error) {
			if (error instanceof NeoError) throw error;
			throw new NeoError("INVALID", "That name does not resolve");
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * Registers the policy for owner kind `app` and the periodic refresh before the gateway re-checks its app routes
	 * (which also runs the policy again). Returns the function that undoes both.
	 */
	register(gateway: GatewayService): () => void {
		const offPolicy = gateway.registerUpstreamPolicy(
			"app",
			(upstream: RouteUpstream) => {
				if (this.d.enabled && !this.d.enabled())
					throw new NeoError(
						"INVALID",
						"Custom apps are off while the desktop is off",
					);
				this.check(requireTcpUpstream(upstream).host);
			},
		);
		const offRecheck = gateway.registerRecheck(() => this.refresh());
		return () => {
			this.stopped = true;
			offPolicy();
			offRecheck();
		};
	}
}

/**
 * "Custom app X was disabled: <reason>" for every app route the gateway left out of Caddy's configuration. X is the app's
 * title when `titleOf` knows it (the `desktop_app` row of the route's owner, M9), else the route's label.
 */
export function disabledAppAttention(
	gateway: GatewayService,
	titleOf?: (appId: string) => string | undefined,
): AttentionItem[] {
	const routes = gateway.routes();
	const items: AttentionItem[] = [];
	for (const { routeId, reason } of gateway.disabledRoutes()) {
		const route = routes.find((r) => r.id === routeId);
		if (!route || route.owner.kind !== "app") continue;
		items.push({
			id: `app-route-disabled:${routeId}`,
			level: "warn",
			title: `Custom app ${titleOf?.(route.owner.id) ?? route.label} was disabled`,
			detail: reason,
			href: null,
		});
	}
	return items;
}
