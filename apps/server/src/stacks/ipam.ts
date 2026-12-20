import { NeoError } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { stackIp, stackSubnet } from "../db/schema.js";

// IPv4 as unsigned 32-bit integers.
const toInt = (ip: string): number => {
	const parts = ip.split(".").map(Number);
	if (
		parts.length !== 4 ||
		parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)
	)
		throw new NeoError("INVALID", "not an IPv4 address");
	return (
		(((parts[0] as number) << 24) |
			((parts[1] as number) << 16) |
			((parts[2] as number) << 8) |
			(parts[3] as number)) >>>
		0
	);
};
const toIp = (n: number): string =>
	[n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");

function parseCidr(cidr: string): { base: number; size: number } {
	const [ip, bits] = cidr.split("/");
	const len = Number(bits);
	if (!ip || !Number.isInteger(len) || len < 8 || len > 30)
		throw new NeoError("INVALID", "not an IPv4 network");
	const size = 2 ** (32 - len);
	return { base: Math.floor(toInt(ip) / size) * size, size };
}

/** Whether `ip` is an address of `cidr`. */
export function inCidr(ip: string, cidr: string): boolean {
	const { base, size } = parseCidr(cidr);
	const n = toInt(ip);
	return n >= base && n < base + size;
}

/**
 * The fixed addresses of published services on `neo-proxy` (D6): `172.30.1.1` upward in the proxy subnet (the first
 * /24 is left to Docker's gateway and to neo). An address belongs to the stack that asked for it until it is released;
 * the table's unique index makes two stacks sharing one impossible even when the server and a job allocate at once.
 */
export class ProxyIpam {
	private readonly first: number;
	private readonly last: number;

	constructor(
		private readonly db: Db,
		private readonly subnet: string,
	) {
		const { base, size } = parseCidr(subnet);
		if (size < 2 ** 9)
			throw new NeoError("INVALID", "the proxy subnet is too small");
		this.first = base + 256 + 1;
		this.last = base + size - 2;
	}

	/** Stable: the same (stack, service) always gets the same address; a new one takes the lowest free. */
	ipFor(stackId: string, service: string): string {
		const allocate = this.db.$client.transaction(() => {
			const mine = this.db
				.select()
				.from(stackIp)
				.all()
				.filter((r) => r.stackId === stackId && r.service === service)[0];
			if (mine) return mine.ip;
			const used = new Set(
				this.db
					.select({ ip: stackIp.ip })
					.from(stackIp)
					.all()
					.map((r) => toInt(r.ip)),
			);
			for (let n = this.first; n <= this.last; n++) {
				const octet = n & 255;
				if (octet === 0 || octet === 255 || used.has(n)) continue;
				const ip = toIp(n);
				this.db.insert(stackIp).values({ stackId, service, ip }).run();
				return ip;
			}
			throw new NeoError("CONFLICT", "the neo-proxy address space is full");
		});
		return allocate.immediate();
	}

	/**
	 * The address of a service that is NOT on neo-proxy but on a network of its own (the dev server of an app, which is not to sit
	 * next to the published services): the gateway reaches it there from the host. The caller is the app builder, which makes the
	 * network and takes the address from it; only a private IPv4 address outside neo's own pools is accepted, and a row that is
	 * outside the proxy subnet is what tells the deploy and the route policy that the service is not on neo-proxy.
	 */
	assignExternal(stackId: string, service: string, ip: string): void {
		const n = toInt(ip);
		const inside = (cidr: string) => inCidr(ip, cidr);
		if (
			!(
				inside("10.0.0.0/8") ||
				inside("172.16.0.0/12") ||
				inside("192.168.0.0/16")
			) ||
			inside(this.subnet) ||
			(n & 255) === 0 ||
			(n & 255) === 255
		)
			throw new NeoError(
				"INVALID",
				"That address cannot be given to a service on a network of its own",
			);
		this.db.$client
			.transaction(() => {
				const taken = this.db
					.select()
					.from(stackIp)
					.all()
					.find(
						(r) =>
							r.ip === ip && !(r.stackId === stackId && r.service === service),
					);
				if (taken)
					throw new NeoError("CONFLICT", `${ip} is given to another service`);
				this.db.$client
					.prepare("delete from stack_ip where stack_id = ? and service = ?")
					.run(stackId, service);
				this.db.insert(stackIp).values({ stackId, service, ip }).run();
			})
			.immediate();
	}

	/** Whether the service has its address on a network of its own (`assignExternal`), not on neo-proxy. */
	isExternal(stackId: string, service: string): boolean {
		const row = this.all().find(
			(r) => r.stackId === stackId && r.service === service,
		);
		return row !== undefined && !inCidr(row.ip, this.subnet);
	}

	/** Whether `ip` is an address given by `assignExternal` (to this stack when `stackId` is given). */
	isExternalAddress(stackId: string | undefined, ip: string): boolean {
		return this.all().some(
			(r) =>
				r.ip === ip &&
				(stackId === undefined || r.stackId === stackId) &&
				!inCidr(r.ip, this.subnet),
		);
	}

	/** One service, or every address of the stack. */
	release(stackId: string, service?: string): void {
		const rows = this.db
			.select()
			.from(stackIp)
			.where(eq(stackIp.stackId, stackId))
			.all()
			.filter((r) => service === undefined || r.service === service);
		for (const r of rows)
			this.db.$client
				.prepare("delete from stack_ip where stack_id = ? and service = ?")
				.run(r.stackId, r.service);
	}

	all(): { stackId: string; service: string; ip: string }[] {
		return this.db.select().from(stackIp).all();
	}

	forStack(stackId: string): { service: string; ip: string }[] {
		return this.all()
			.filter((r) => r.stackId === stackId)
			.map(({ service, ip }) => ({ service, ip }));
	}
}

/** A deleted stack gives its neo-proxy addresses and LAN subnets back. */
export function releaseAddressesOnDelete(
	stacks: { onDeleted(hook: (stack: { id: string }) => void): void },
	proxy: ProxyIpam,
	lan: LanSubnets,
): void {
	stacks.onDeleted((stack) => {
		proxy.release(stack.id);
		lan.release(stack.id);
	});
}

/** One /24 of the LAN-allowed pool per network of a stack that may reach the LAN (D6). */
export class LanSubnets {
	private readonly base: number;
	private readonly count: number;

	constructor(
		private readonly db: Db,
		pool: string,
	) {
		const { base, size } = parseCidr(pool);
		if (size < 256) throw new NeoError("INVALID", "the LAN pool is too small");
		this.base = base;
		this.count = size / 256;
	}

	subnetFor(stackId: string, network: string): string {
		const allocate = this.db.$client.transaction(() => {
			const rows = this.db.select().from(stackSubnet).all();
			const mine = rows.find(
				(r) => r.stackId === stackId && r.network === network,
			);
			if (mine) return mine.subnet;
			const used = new Set(rows.map((r) => r.subnet));
			for (let i = 0; i < this.count; i++) {
				const subnet = `${toIp(this.base + i * 256)}/24`;
				if (used.has(subnet)) continue;
				this.db.insert(stackSubnet).values({ stackId, network, subnet }).run();
				return subnet;
			}
			throw new NeoError("CONFLICT", "the LAN subnet pool is full");
		});
		return allocate.immediate();
	}

	release(stackId: string): void {
		this.db.delete(stackSubnet).where(eq(stackSubnet.stackId, stackId)).run();
	}

	forStack(stackId: string): { network: string; subnet: string }[] {
		return this.db
			.select()
			.from(stackSubnet)
			.where(eq(stackSubnet.stackId, stackId))
			.all()
			.map(({ network, subnet }) => ({ network, subnet }));
	}
}

/** Whether two IPv4 networks share addresses (one contains the other). A malformed network overlaps with everything. */
export function cidrOverlaps(a: string, b: string): boolean {
	try {
		const x = parseCidr(a);
		const y = parseCidr(b);
		return x.base < y.base + y.size && y.base < x.base + x.size;
	} catch {
		return true;
	}
}
