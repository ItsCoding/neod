import type { DnsMessage } from "./parse/dns.js";

// DNS answers count only when they answer a query that this host's network just carried (spec 3.4): the answer's transaction id
// and its 4-tuple (the other way round) must match a query seen in the last 5 seconds, and what it says must follow from the
// question: an address counts for the name that was asked, directly or through the CNAMEs of the answer. An unmatched answer
// is dropped and counted. Anyone on the network can still race a forged answer to a real query; that is why a name is shown
// with its source, and why only a name the same owner asked for is allowed to be the key of a "new destination".

export const QUERY_WINDOW_MS = 5_000;
export const MAX_PENDING_QUERIES = 10_000;
export const MAX_NAME_TTL_S = 86_400;

export interface DnsEnds {
	srcIp: string;
	srcPort: number;
	dstIp: string;
	dstPort: number;
}

export interface NameObservation {
	ip: string;
	name: string;
	ttl: number;
	/** Who sent the query. */
	queriedBy: string;
}

interface Pending {
	qname: string;
	qtype: number;
	srcIp: string;
	expires: number;
}

export class DnsMatcher {
	private pending = new Map<string, Pending>();
	/** Answers that matched no query, or did not follow from their question. */
	unmatched = 0;
	/** Queries dropped because too many were waiting. */
	evicted = 0;

	constructor(
		private readonly windowMs = QUERY_WINDOW_MS,
		private readonly max = MAX_PENDING_QUERIES,
	) {}

	private static key(a: DnsEnds, id: number): string {
		return `${a.srcIp}|${a.srcPort}|${a.dstIp}|${a.dstPort}|${id}`;
	}

	/** A query (qr = false) was seen. */
	query(ends: DnsEnds, msg: DnsMessage, now: number): void {
		if (msg.qr || msg.questions.length !== 1) return;
		const q = msg.questions[0];
		if (!q) return;
		this.expire(now);
		if (this.pending.size >= this.max) {
			// the oldest goes: the map is in insertion order
			const oldest = this.pending.keys().next().value;
			if (oldest !== undefined) this.pending.delete(oldest);
			this.evicted++;
		}
		this.pending.set(DnsMatcher.key(ends, msg.id), {
			qname: q.name,
			qtype: q.type,
			srcIp: ends.srcIp,
			expires: now + this.windowMs,
		});
	}

	/**
	 * An answer (qr = true) was seen, with its own source and destination. Returns the names it gives, or null when it matches
	 * no query. An answer with no usable address (an empty one) matches but gives no names.
	 */
	answer(
		ends: DnsEnds,
		msg: DnsMessage,
		now: number,
	): NameObservation[] | null {
		if (!msg.qr || msg.questions.length !== 1) return this.reject();
		this.expire(now);
		// the answer comes from where the query went and goes to where it came from
		const key = DnsMatcher.key(
			{
				srcIp: ends.dstIp,
				srcPort: ends.dstPort,
				dstIp: ends.srcIp,
				dstPort: ends.srcPort,
			},
			msg.id,
		);
		const p = this.pending.get(key);
		const q = msg.questions[0];
		if (!p || !q || q.name !== p.qname || q.type !== p.qtype)
			return this.reject();
		// the names that the question stands for: the name asked, then each CNAME target that follows from it
		const names = new Set([p.qname]);
		for (
			let changed = true, pass = 0;
			changed && pass < msg.answers.length + 1;
			pass++
		) {
			changed = false;
			for (const a of msg.answers)
				if (a.cname !== undefined && names.has(a.name) && !names.has(a.cname)) {
					names.add(a.cname);
					changed = true;
				}
		}
		const out: NameObservation[] = [];
		for (const a of msg.answers) {
			if (a.addr === undefined || !names.has(a.name)) continue;
			out.push({
				ip: a.addr,
				name: p.qname,
				ttl: Math.min(a.ttl, MAX_NAME_TTL_S),
				queriedBy: p.srcIp,
			});
		}
		return out;
	}

	private reject(): null {
		this.unmatched++;
		return null;
	}

	private expire(now: number): void {
		for (const [key, p] of this.pending) {
			// insertion order is time order, so the first one that is still good ends the walk
			if (p.expires > now) break;
			this.pending.delete(key);
		}
	}

	get size(): number {
		return this.pending.size;
	}
}
