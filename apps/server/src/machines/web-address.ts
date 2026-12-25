import { randomBytes } from "node:crypto";
import type { HostAddresses } from "@neo/host";
import {
	INFRASTRUCTURE_HINT,
	internalUrl,
	isPrivateIpv4,
	MAX_WEB_ADDRESSES,
	type Machine,
	NeoError,
	type Nic,
	ownerSlotOf,
	type RouteCheck,
	type RouteUpstream,
	requireTcpUpstream,
	type WebAddress,
	type WebAddressEntry,
	type WebAddressRemoveInput,
	type WebAddressSetInput,
} from "@neo/shared";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import type { AllowOpening } from "../gateway/routes.js";
import { type GatewayService, onNotLive } from "../gateway/service.js";

export interface WebAddressOptions {
	db: Db;
	gateway: GatewayService;
	machines: () => Machine[];
	clock: () => number;
	/** The network cards of a machine (the driver knows their networks); without it the network check is skipped. */
	nics?: (name: string) => Promise<Nic[]>;
	/** The router, nameservers and addresses of this host, which no machine may claim as its own. */
	addresses?: HostAddresses;
	/** Where a skipped check is written (n-5): without it the failure is silent. */
	log?: { warn(o: object, m: string): void };
}

type Who = { actor?: string; ip?: string };

const ipv4ToInt = (ip: string): number =>
	ip.split(".").reduce((acc, part) => acc * 256 + Number(part), 0);

function inCidr(ip: string, cidr: string): boolean {
	const [base, bits] = cidr.split("/");
	const length = Number(bits);
	if (!base || !Number.isInteger(length) || length < 0 || length > 32)
		return false;
	const size = 2 ** (32 - length);
	return (
		Math.floor(ipv4ToInt(ip) / size) === Math.floor(ipv4ToInt(base) / size)
	);
}

/**
 * The extra rule for the routes of machines: a machine is reached on its private LAN address (RFC 1918). Registered with
 * the gateway next to the default policy (no loopback, own addresses, Tailscale range) and additive with whatever phase 3
 * registers for the same kind.
 */
export function machineUpstreamCheck(given: RouteUpstream): void {
	const upstream = requireTcpUpstream(given);
	if (!isPrivateIpv4(upstream.host))
		throw new NeoError(
			"INVALID",
			"A machine's web address must point at a private address (10.x.x.x, 172.16-31.x.x or 192.168.x.x)",
		);
}

/**
 * The web addresses of a machine (2b.5): a machine can have several (at most MAX_WEB_ADDRESSES), each one gateway route
 * owned by the machine's UUID (so a rename keeps them) with a slot of its own. The route is the only record: the label,
 * port and scheme live in it, and the address it points at is the one the machine had when the web address was saved.
 * A machine that later gets another address is reported (`ipMismatch`) per address, never followed: what a name points at
 * changes only when the owner saves it again.
 */
export class WebAddressService {
	readonly #o: WebAddressOptions;
	/** Set by the Cloudflare service: removes the public names of a machine (by UUID) in Cloudflare and in the database. */
	publicNamesCleanup?: (machineId: string) => Promise<void>;

	constructor(options: WebAddressOptions) {
		this.#o = options;
	}

	#machine(name: string): Machine {
		const machine = this.#o.machines().find((m) => m.name === name);
		if (!machine)
			throw new NeoError("NOT_FOUND", `The machine ${name} does not exist`);
		return machine;
	}

	/** Every web address of the machine, sorted by label (one per route). */
	#entries(machine: Machine): WebAddress[] {
		const names = this.#o.gateway.names();
		if (!names) return [];
		return this.#o.gateway.routesOf("machine", machine.id).map((route) => {
			const { host, port, scheme, tlsInsecure } = requireTcpUpstream(
				route.upstream,
			);
			return {
				slot: ownerSlotOf(route.owner),
				label: route.label,
				port,
				scheme,
				tlsInsecure,
				auth: route.auth,
				ip: host,
				url: internalUrl(route.label, names),
				ipMismatch:
					machine.ip && machine.ip !== host
						? `${machine.name} now reports ${machine.ip}; the web address still points at ${host}. Save it again to follow.`
						: null,
			};
		});
	}

	list(): WebAddressEntry[] {
		return this.#o.machines().flatMap((machine) =>
			this.#entries(machine).map((entry) => ({
				name: machine.name,
				...entry,
			})),
		);
	}

	get(name: string): WebAddress[] {
		return this.#entries(this.#machine(name));
	}

	/**
	 * The address comes from the guest (agent), a lease or ARP, and a compromised guest can report any address. So it is
	 * refused when it is the router, a nameserver or an address of this host, or the address another machine reports,
	 * and, where the driver knows the network of the machine's cards, when it cannot be on that network: a machine only
	 * on `br0` must be inside the LAN, one only on NAT must not be (it is behind the host). Other bridges (a VLAN, an
	 * isolated network) and mixed or foreign cards are not decided. Not checked: the NAT range itself (libvirt's is
	 * configurable and the driver does not report it), Docker bridges and other devices of the LAN.
	 *
	 * The router and the nameservers can be the machine itself (a Pi-hole, AdGuard Home or OPNsense VM): the owner
	 * acknowledges that per save, and the acknowledgement is what the caller audits (the return value). The addresses of
	 * this host cannot be acknowledged away.
	 * @returns what the acknowledgement let through (for the audit row), or null
	 */
	async #assertOwnAddress(
		machine: Machine,
		ip: string,
		acknowledged: boolean,
	): Promise<string | null> {
		const addresses = this.#o.addresses;
		let overridden: string | null = null;
		if (addresses) {
			const warn = (what: string) => (error: unknown) => {
				this.#o.log?.warn(
					{ err: error instanceof Error ? error.message : String(error) },
					`web address check skipped: ${what} could not be read`,
				);
				return null;
			};
			const [router, lan, tailscale, lanCidr, resolvers] = await Promise.all([
				addresses.router().catch(warn("the router address")),
				addresses.lan().catch(warn("the LAN address")),
				addresses.tailscale().catch(warn("the Tailscale address")),
				addresses.lanCidr().catch(warn("the LAN network")),
				addresses
					.resolvers()
					.catch(warn("the nameservers"))
					.then((list) => list ?? ([] as string[])),
			]);
			const host = new Set<string>();
			if (lan) host.add(lan);
			if (tailscale) host.add(tailscale);
			if (host.has(ip))
				throw new NeoError(
					"CONFLICT",
					`${machine.name} reports ${ip}, which is this host; that cannot be the machine's own address`,
				);
			const infrastructure = new Map<string, string>();
			for (const resolver of resolvers)
				infrastructure.set(resolver, "a DNS server of this host");
			if (router) infrastructure.set(router, "your router");
			const taken = infrastructure.get(ip);
			if (taken) {
				if (!acknowledged)
					throw new NeoError(
						"CONFLICT",
						`${machine.name} reports ${ip}, which is ${taken}; that is not the machine's own address unless the machine is that device. ${INFRASTRUCTURE_HINT}`,
					);
				overridden = `${ip} is ${taken}`;
			}
			const nics = await this.#o
				.nics?.(machine.name)
				.catch(warn("the network cards of the machine"));
			if (nics && nics.length > 0 && lanCidr) {
				const onLan = nics.every(
					(nic) => nic.source.kind === "bridge" && nic.source.bridge === "br0",
				);
				const onNat = nics.every((nic) => nic.source.kind === "nat");
				if (onLan && !inCidr(ip, lanCidr))
					throw new NeoError(
						"CONFLICT",
						`${machine.name} is on the LAN bridge, but ${ip} is outside the LAN ${lanCidr}`,
					);
				if (onNat && inCidr(ip, lanCidr))
					throw new NeoError(
						"CONFLICT",
						`${machine.name} is on the NAT network, but ${ip} is inside the LAN ${lanCidr}`,
					);
			}
		}
		const other = this.#o
			.machines()
			.find((m) => m.id !== machine.id && m.ip === ip);
		if (other)
			throw new NeoError(
				"CONFLICT",
				`${other.name} reports ${ip} as well; wait until ${machine.name} has its own address`,
			);
		return overridden;
	}

	/**
	 * The checks that every upstream at a machine's reported address passes, for a web address and for a public name alike:
	 * the machine runs and reports an address, the address can be the machine's own (`#assertOwnAddress`, with the
	 * acknowledgement for the router or a nameserver), it is private (RFC 1918), and the gateway's policies for machines
	 * accept it (not this host, not Tailscale, never inside the Docker networks).
	 * @returns the address the upstream would point at, and what the acknowledgement let through (for the audit row), or null
	 */
	async assertMachineUpstream(
		machine: Machine,
		port: number,
		scheme: "http" | "https",
		acknowledged: boolean,
	): Promise<{ host: string; overridden: string | null }> {
		if (machine.state !== "running")
			throw new NeoError("CONFLICT", `Start ${machine.name} first`);
		// read once: the address the checks saw is the one the caller stores
		const host = machine.ip;
		if (!host)
			throw new NeoError(
				"CONFLICT",
				`${machine.name} has no address yet; wait until it reports one`,
			);
		const overridden = await this.#assertOwnAddress(
			machine,
			host,
			acknowledged,
		);
		const upstream: RouteUpstream = {
			host,
			port,
			scheme,
			tlsInsecure: false,
		};
		machineUpstreamCheck(upstream);
		this.#o.gateway.assertUpstream(
			{ kind: "machine", uuid: machine.id },
			upstream,
		);
		return { host, overridden };
	}

	/** Creates a web address (no slot) or changes one of the machine's (slot; NOT_FOUND when it is not the machine's). */
	async set(input: WebAddressSetInput, who: Who): Promise<WebAddress> {
		const machine = this.#machine(input.name);
		const existing = this.#o.gateway.routesOf("machine", machine.id);
		if (
			input.slot !== undefined &&
			!existing.some((r) => ownerSlotOf(r.owner) === input.slot)
		)
			throw new NeoError(
				"NOT_FOUND",
				`${machine.name} has no web address ${input.slot}`,
			);
		const limit = () =>
			new NeoError(
				"CONFLICT",
				`A machine can have at most ${MAX_WEB_ADDRESSES} web addresses; remove one first`,
			);
		if (input.slot === undefined && existing.length >= MAX_WEB_ADDRESSES)
			throw limit();
		const { host, overridden } = await this.assertMachineUpstream(
			machine,
			input.port,
			input.scheme,
			input.acknowledgeInfrastructure === true,
		);
		const slot = input.slot ?? randomBytes(6).toString("hex");
		// the checks above waited: a second new address that was saved meanwhile counts
		if (
			input.slot === undefined &&
			this.#o.gateway.routesOf("machine", machine.id).length >=
				MAX_WEB_ADDRESSES
		)
			throw limit();
		const log = () =>
			writeAudit(this.#o.db, this.#o.clock(), {
				actor: who.actor,
				action: `machine.webaddress.set ${input.label} ${input.scheme}:${input.port} slot ${slot}${input.auth ? ` auth:${input.auth}` : ""}${overridden ? ` (acknowledged by the owner: ${overridden})` : ""}`,
				target: machine.name,
				ip: who.ip,
			});
		await this.#o.gateway
			.putRoute({
				owner: { kind: "machine", uuid: machine.id, slot },
				label: input.label,
				upstream: {
					host,
					port: input.port,
					scheme: input.scheme,
					tlsInsecure: input.tlsInsecure,
				},
				access: { kind: "any" },
				// Omitted: the address keeps its choice (the route is the only record).
				...(input.auth ? { auth: input.auth } : {}),
			})
			.catch(onNotLive(log));
		log();
		const entry = this.#entries(machine).find((e) => e.slot === slot);
		if (!entry) throw new NeoError("UNAVAILABLE", "The gateway is not set up");
		return entry;
	}

	/**
	 * The public Cloudflare names of a machine (VM publishing) own their target, so they go only with the machine: when it is
	 * deleted. The routes are removed FIRST and this cleanup runs after them. A failure never keeps the route or the machine: it is
	 * written to the audit trail (without the error text, which can carry Cloudflare's wording). What could not be removed
	 * is switched off, stays listed on the Publishing tab for the owner to remove, and is retried by the Cloudflare
	 * service's reconcile.
	 */
	async #dropPublicNames(machine: Machine, who: Who): Promise<void> {
		if (!this.publicNamesCleanup) return;
		try {
			await this.publicNamesCleanup(machine.id);
		} catch {
			writeAudit(this.#o.db, this.#o.clock(), {
				actor: who.actor,
				action: "machine.webaddress.public-names-failed",
				target: machine.name,
				ip: who.ip,
			});
		}
	}

	/** Removes one web address of the machine; its other addresses and its public names stay. */
	async remove(
		input: WebAddressRemoveInput,
		who: Who,
		/** The owner's password step: an address with the sign-in is not removed without it. */
		allow?: AllowOpening,
	): Promise<void> {
		const machine = this.#machine(input.name);
		const route = this.#routeOf(machine, input.slot);
		await this.#o.gateway.removeRoute(route.owner, allow);
		writeAudit(this.#o.db, this.#o.clock(), {
			actor: who.actor,
			action: `machine.webaddress.remove ${route.label} slot ${input.slot}`,
			target: machine.name,
			ip: who.ip,
		});
	}

	#routeOf(machine: Machine, slot: string) {
		const route = this.#o.gateway
			.routesOf("machine", machine.id)
			.find((r) => ownerSlotOf(r.owner) === slot);
		if (!route)
			throw new NeoError(
				"NOT_FOUND",
				`${machine.name} has no web address ${slot}`,
			);
		return route;
	}

	async verify(name: string, slot: string): Promise<RouteCheck> {
		const route = this.#routeOf(this.#machine(name), slot);
		return this.#o.gateway.verifyRoute(route.id);
	}

	/** The machine is gone: all its routes go with it, then all its public names. Callers catch: the delete already happened. */
	async forget(machine: Machine, who: Who): Promise<void> {
		// A gateway failure must not skip the Cloudflare cleanup: it is audited (without the error text) and the cleanup runs.
		try {
			await this.#o.gateway.removeOwnerRoutes("machine", machine.id);
		} catch (error) {
			this.#o.log?.warn({ error }, "removing the web addresses failed");
			writeAudit(this.#o.db, this.#o.clock(), {
				actor: who.actor,
				action: "machine.webaddress.routes-failed",
				target: machine.name,
				ip: who.ip,
			});
		}
		await this.#dropPublicNames(machine, who);
		writeAudit(this.#o.db, this.#o.clock(), {
			actor: who.actor,
			action: "machine.webaddress.remove (machine deleted)",
			target: machine.name,
			ip: who.ip,
		});
	}
}
