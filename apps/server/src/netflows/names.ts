import { promises as dns } from "node:dns";
import type { NameSource } from "@neo/shared";
import { classifyIp } from "./scope.js";

// What to call a destination (docs/superpowers/specs/2026-11-23-network-flows-design.md, 3.6). In order: a name from a DNS
// answer that matched a query ("dns"), a TLS server name ("tls"), a reverse lookup ("rdns", shown muted), the bare address.
// Names are display data, with one exception: the key of a "new destination" is a DNS name only when the same owner asked for
// it (`verifiedForOwner`); a name an address merely appeared with is not enough, because anyone on the network can send a
// forged answer. Entries live as long as the answer said, at most a day.

export const MAX_NAME_TTL_MS = 24 * 3_600_000;
const MIN_NAME_TTL_MS = 60_000;
const MAX_ENTRIES = 50_000;
const MAX_NAMES_PER_IP = 8;
const MAX_QUERIERS = 8;
export const RDNS_TTL_MS = 24 * 3_600_000;
const RDNS_NEGATIVE_TTL_MS = 3_600_000;
const RDNS_MAX_IN_FLIGHT = 20;
const RDNS_MAX_QUEUE = 200;
const RDNS_TIMEOUT_MS = 3_000;
/** Entries of the reverse-name cache (answers and "no name" alike); the least recently used go first. */
export const RDNS_MAX_ENTRIES = 20_000;

const HOSTNAME =
	/^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*$/;

export interface NameChoice {
	/** The name, or the address itself when there is none. */
	name: string;
	source: NameSource;
	/** A DNS name that the owner of the flow itself asked for. */
	verifiedForOwner: boolean;
}

interface Heard {
	expires: number;
	queriers: Set<string>;
	at: number;
}

interface PerIp {
	dns: Map<string, Heard>;
	tls: Map<string, Heard>;
}

export interface NameMapOptions {
	now?: () => number;
	/** The reverse lookup of one address (default: the system resolver). */
	reverse?: (ip: string) => Promise<string[]>;
	/** The most reverse names kept (default `RDNS_MAX_ENTRIES`). */
	rdnsMax?: number;
}

export class NameMap {
	private readonly byIp = new Map<string, PerIp>();
	private readonly rdns = new Map<
		string,
		{ name: string | null; expires: number }
	>();
	private readonly queue: string[] = [];
	private inFlight = 0;
	private readonly asking = new Set<string>();
	private readonly now: () => number;
	private readonly reverse: (ip: string) => Promise<string[]>;
	/** Reverse lookups dropped because too many were waiting. */
	rdnsDropped = 0;

	private readonly rdnsMax: number;

	constructor(options: NameMapOptions = {}) {
		this.now = options.now ?? Date.now;
		this.reverse = options.reverse ?? ((ip) => dns.reverse(ip));
		this.rdnsMax = options.rdnsMax ?? RDNS_MAX_ENTRIES;
	}

	/** A name from a matched DNS answer or a ClientHello. */
	observe(o: {
		ip: string;
		name: string;
		source: "dns" | "tls";
		ttlS: number;
		queriedBy: string | null;
	}): void {
		const t = this.now();
		const ttl = Math.min(
			MAX_NAME_TTL_MS,
			Math.max(MIN_NAME_TTL_MS, o.ttlS * 1000),
		);
		let per = this.byIp.get(o.ip);
		if (!per) {
			if (this.byIp.size >= MAX_ENTRIES) this.sweep(t);
			per = { dns: new Map(), tls: new Map() };
			this.byIp.set(o.ip, per);
		}
		const names = o.source === "dns" ? per.dns : per.tls;
		let heard = names.get(o.name);
		if (!heard) {
			if (names.size >= MAX_NAMES_PER_IP) {
				const oldest = names.keys().next().value;
				if (oldest !== undefined) names.delete(oldest);
			}
			heard = { expires: 0, queriers: new Set(), at: t };
			names.set(o.name, heard);
		} else {
			// most recent last, so the oldest is the first key
			names.delete(o.name);
			names.set(o.name, heard);
		}
		heard.expires = Math.max(heard.expires, t + ttl);
		heard.at = t;
		if (
			o.queriedBy &&
			(heard.queriers.size < MAX_QUERIERS || heard.queriers.has(o.queriedBy))
		)
			heard.queriers.add(o.queriedBy);
	}

	/**
	 * The name for an address, for a flow whose initiator was at `sourceIps` (the addresses of its owner). With `reverse` set
	 * (the peer is one that this host or its devices connected to), starts a reverse lookup in the background when nothing else
	 * names it: the next call may know. Without it (an inbound peer, a scanner) no query is ever sent: the PTR query would tell
	 * the owner of that address's reverse zone that this host looked it up. A reverse name that was asked for earlier is used.
	 */
	lookup(
		ip: string,
		sourceIps: readonly string[],
		reverse = false,
	): NameChoice {
		const t = this.now();
		const per = this.byIp.get(ip);
		if (per) {
			let fallback: string | null = null;
			let verified: string | null = null;
			for (const [name, h] of per.dns) {
				if (h.expires <= t) continue;
				fallback = name;
				if (sourceIps.some((s) => h.queriers.has(s))) verified = name;
			}
			if (verified)
				return { name: verified, source: "dns", verifiedForOwner: true };
			if (fallback)
				return { name: fallback, source: "dns", verifiedForOwner: false };
			let tls: string | null = null;
			for (const [name, h] of per.tls) if (h.expires > t) tls = name;
			if (tls) return { name: tls, source: "tls", verifiedForOwner: false };
		}
		const r = this.rdns.get(ip);
		if (r && r.expires > t) {
			// most recently used last
			this.rdns.delete(ip);
			this.rdns.set(ip, r);
			if (r.name)
				return { name: r.name, source: "rdns", verifiedForOwner: false };
		} else if (reverse) {
			this.requestReverse(ip);
		}
		return { name: ip, source: "ip", verifiedForOwner: false };
	}

	/** Whether any name is known for the address (for tests and the status). */
	size(): number {
		return this.byIp.size;
	}

	/** The reverse names (and "no name" answers) in the cache. */
	rdnsSize(): number {
		return this.rdns.size;
	}

	private rdnsSet(ip: string, entry: { name: string | null; expires: number }) {
		this.rdns.delete(ip);
		this.rdns.set(ip, entry);
		if (this.rdns.size <= this.rdnsMax) return;
		// expired answers first, then the least recently used, down to 90 %: one sweep serves the next many insertions
		const t = this.now();
		const target = Math.floor(this.rdnsMax * 0.9);
		for (const [k, v] of this.rdns) if (v.expires <= t) this.rdns.delete(k);
		for (const k of this.rdns.keys()) {
			if (this.rdns.size <= target) break;
			this.rdns.delete(k);
		}
	}

	private sweep(t: number): void {
		for (const [ip, per] of this.byIp) {
			for (const m of [per.dns, per.tls])
				for (const [name, h] of m) if (h.expires <= t) m.delete(name);
			if (per.dns.size === 0 && per.tls.size === 0) this.byIp.delete(ip);
		}
		// still full: the oldest quarter goes
		if (this.byIp.size >= MAX_ENTRIES) {
			let drop = Math.ceil(MAX_ENTRIES / 4);
			for (const ip of this.byIp.keys()) {
				if (drop-- <= 0) break;
				this.byIp.delete(ip);
			}
		}
	}

	private requestReverse(ip: string): void {
		const c = classifyIp(ip);
		// the tailnet names its own peers exactly, and loopback, link-local and multicast addresses have no reverse name
		if (c !== "public" && c !== "private") return;
		const have = this.rdns.get(ip);
		if (have && have.expires > this.now()) return;
		if (this.asking.has(ip) || this.queue.includes(ip)) return;
		if (this.queue.length >= RDNS_MAX_QUEUE) {
			this.queue.shift();
			this.rdnsDropped++;
		}
		this.queue.push(ip);
		this.pump();
	}

	private pump(): void {
		while (this.inFlight < RDNS_MAX_IN_FLIGHT) {
			const ip = this.queue.shift();
			if (ip === undefined) return;
			this.inFlight++;
			this.asking.add(ip);
			this.reverseWithTimeout(ip)
				.then((names) => {
					const name =
						names.map(clean).find((n): n is string => n !== null) ?? null;
					const ttl = name ? RDNS_TTL_MS : RDNS_NEGATIVE_TTL_MS;
					this.rdnsSet(ip, { name, expires: this.now() + ttl });
				})
				.catch(() => {
					this.rdnsSet(ip, {
						name: null,
						expires: this.now() + RDNS_NEGATIVE_TTL_MS,
					});
				})
				.finally(() => {
					this.inFlight--;
					this.asking.delete(ip);
					this.pump();
				});
		}
	}

	private reverseWithTimeout(ip: string): Promise<string[]> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error("timeout")),
				RDNS_TIMEOUT_MS,
			);
			timer.unref?.();
			this.reverse(ip).then(
				(v) => {
					clearTimeout(timer);
					resolve(v);
				},
				(e) => {
					clearTimeout(timer);
					reject(e);
				},
			);
		});
	}

	get reverseInFlight(): number {
		return this.inFlight;
	}
}

function clean(raw: string): string | null {
	const name = raw.toLowerCase().replace(/\.$/, "");
	return name.length > 0 && name.length <= 253 && HOSTNAME.test(name)
		? name
		: null;
}
