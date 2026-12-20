import type { Readable } from "node:stream";
import type { FlowSource } from "@neo/host";
import { Aggregator, WINDOW_MS } from "./aggregate.js";
import type { ChildMessage, SourceMessage, TickItem } from "./ipc.js";
import { DnsMatcher } from "./match.js";
import { parseArp, parseNd } from "./parse/arp.js";
import { type CtEvent, parseConntrackLine } from "./parse/conntrack.js";
import { dnsOverTcp, parseDns } from "./parse/dns.js";
import {
	ETHERTYPE_ARP,
	linkLayer,
	PROTO_ICMPV6,
	PROTO_TCP,
	PROTO_UDP,
	parsePacket,
} from "./parse/packet.js";
import { PcapReader, type PcapRecord } from "./parse/pcap.js";
import { parseClientHelloSni } from "./parse/tls.js";
import { createSocketSource } from "./source.js";

// The parser child (docs/superpowers/specs/2026-11-23-network-flows-design.md, 3.4). It runs as a child process of neo with no
// capabilities of its own, and does the one dangerous thing of the feature: it reads bytes that anyone on the network can
// shape (DNS, TLS ClientHello, ARP and ND packets, and text that conntrack wrote about them). It owns the connections to the
// capture units, parses, counts, limits, and sends typed messages (ipc.ts) to neo. It never imports the database or any neo
// service. Every packet is parsed inside try/catch; limits protect the CPU, the memory and the queue to neo; whatever is
// dropped is counted.

export interface ChildLimits {
	/** Packets parsed per second; the rest are counted as dropped. */
	packetsPerSecond: number;
	/** Conntrack lines read per second (a burst of connections is far more than packets of DNS and ClientHellos). */
	linesPerSecond: number;
	/** Distinct keys per 5 s window. */
	maxKeys: number;
	/** The flows remembered to turn counters into deltas. */
	maxKnown: number;
	/** Live-ticker items per second. */
	ticksPerSecond: number;
}

export const DEFAULT_LIMITS: ChildLimits = {
	packetsPerSecond: 2_000,
	linesPerSecond: 50_000,
	maxKeys: 20_000,
	// the kernel's default nf_conntrack_max: it never holds more flows than this, so the child's memory stays predictable (M10)
	maxKnown: 262_144,
	ticksPerSecond: 100,
};

export interface ChildOptions {
	source: FlowSource;
	/** Sends a message to neo; false when it was dropped (the queue to neo is full). */
	send: (msg: ChildMessage) => boolean;
	now?: () => number;
	windowMs?: number;
	limits?: Partial<ChildLimits>;
	/** Reconnect delays for a source that went away, ms. */
	reconnect?: { minMs: number; maxMs: number };
	/** The longest a conntrack dump may take, ms. */
	dumpTimeoutMs?: number;
}

export interface RunningChild {
	/** Reads a conntrack dump now (turns the counters of long flows into deltas). Resolves when it is read. */
	dump(): Promise<void>;
	stop(): void;
}

class TokenBucket {
	private tokens: number;
	private last: number;
	constructor(
		private readonly perSecond: number,
		now: number,
	) {
		this.tokens = perSecond;
		this.last = now;
	}
	take(now: number): boolean {
		this.tokens = Math.min(
			this.perSecond,
			this.tokens + ((now - this.last) * this.perSecond) / 1000,
		);
		this.last = now;
		if (this.tokens < 1) return false;
		this.tokens -= 1;
		return true;
	}
}

const MAX_LINE = 64 * 1024;
const FRESH_FLOW_S = 10;
const TLS_NAME_TTL_S = 3_600;
const DEDUPE_MS = 30_000;
const MAX_DEDUPE = 5_000;

const delta = (current: number, previous: number): number =>
	current >= previous ? current - previous : current;

interface Known {
	bytesOrig: number;
	bytesReply: number;
	seen: number;
}

export function startChild(options: ChildOptions): RunningChild {
	const now = options.now ?? Date.now;
	const limits = { ...DEFAULT_LIMITS, ...options.limits };
	const windowMs = options.windowMs ?? WINDOW_MS;
	const reconnect = options.reconnect ?? { minMs: 1_000, maxMs: 30_000 };
	const dumpTimeoutMs = options.dumpTimeoutMs ?? 60_000;
	const { source } = options;

	const agg = new Aggregator(now(), limits.maxKeys);
	const matcher = new DnsMatcher();
	const known = new Map<number, Known>();
	const packetBucket = new TokenBucket(limits.packetsPerSecond, now());
	const lineBucket = new TokenBucket(limits.linesPerSecond, now());
	const tickBucket = new TokenBucket(limits.ticksPerSecond, now());
	const counters = {
		parseErrors: 0,
		dropped: 0,
		tlsTruncated: 0,
		ctLines: 0,
		packets: 0,
	};
	const recent = new Map<string, number>();
	const timers = new Set<ReturnType<typeof setTimeout>>();
	const streams = new Set<Readable>();
	const states: Record<SourceMessage["kind"], SourceMessage["state"] | null> = {
		ct: null,
		ctdump: null,
		pcap: null,
	};
	let stopped = false;
	let dumping = false;
	let lastCounters = "";

	const send = (msg: ChildMessage) => {
		if (!options.send(msg)) counters.dropped++;
	};

	const setState = (
		kind: SourceMessage["kind"],
		state: SourceMessage["state"],
	) => {
		if (states[kind] === state) return;
		states[kind] = state;
		send({ t: "source", kind, state });
	};

	const later = (fn: () => void, ms: number) => {
		const timer = setTimeout(() => {
			timers.delete(timer);
			if (!stopped) fn();
		}, ms);
		timers.add(timer);
		timer.unref?.();
		return timer;
	};

	// a message about the same thing is sent once in a while, not for every packet that repeats it
	const fresh = (key: string, t: number): boolean => {
		const seen = recent.get(key);
		if (seen !== undefined && t - seen < DEDUPE_MS) return false;
		if (recent.size >= MAX_DEDUPE) {
			for (const [k, at] of recent) if (t - at >= DEDUPE_MS) recent.delete(k);
			if (recent.size >= MAX_DEDUPE) recent.clear();
		}
		recent.set(key, t);
		return true;
	};

	// ---- conntrack ----

	const markLossy = (t: number) => {
		// once per window: a burst that drops thousands of lines must not fill the queue to neo with the same message (M4)
		if (agg.isLossy) return;
		agg.markLossy();
		send({ t: "lossy", from: agg.windowStart, to: t });
	};

	function onConntrack(e: CtEvent) {
		const t = now();
		const ts = e.ts ?? t;
		const base = {
			proto: e.proto,
			src: e.orig.src,
			dst: e.orig.dst,
			dport: e.orig.dport,
			rsrc: e.reply.src,
			rdst: e.reply.dst,
			mark: e.mark,
			ts,
		};
		let bytesOrig = 0;
		let bytesReply = 0;
		let flows = 0;
		const old = known.get(e.id);
		const young = (e.deltaTime ?? 0) <= FRESH_FLOW_S;
		if (e.event === "NEW") {
			// a dump may have listed the flow before its NEW was read: it is known then, and already counted
			if (old) old.seen = t;
			else {
				flows = 1;
				if (known.size < limits.maxKnown)
					known.set(e.id, { bytesOrig: 0, bytesReply: 0, seen: t });
			}
		} else if (e.event === "DESTROY") {
			if (old) {
				bytesOrig = delta(e.bytesOrig, old.bytesOrig);
				bytesReply = delta(e.bytesReply, old.bytesReply);
			} else if (young) {
				// a flow whose start was missed (lost events) but that was short: it counts in full
				bytesOrig = e.bytesOrig;
				bytesReply = e.bytesReply;
				flows = 1;
			}
			known.delete(e.id);
		} else {
			if (old) {
				bytesOrig = delta(e.bytesOrig, old.bytesOrig);
				bytesReply = delta(e.bytesReply, old.bytesReply);
			} else if (young) {
				bytesOrig = e.bytesOrig;
				bytesReply = e.bytesReply;
				flows = 1;
			}
			// a flow that was already running when we first see it only sets the baseline
			if (known.size < limits.maxKnown || old)
				known.set(e.id, {
					bytesOrig: e.bytesOrig,
					bytesReply: e.bytesReply,
					seen: t,
				});
		}
		if (bytesOrig > 0 || bytesReply > 0 || flows > 0)
			agg.add({ ...base, bytesOrig, bytesReply, flows });
		if (e.event !== "DUMP" && tickBucket.take(t)) {
			const item: TickItem = {
				ts,
				event: e.event,
				proto: e.proto,
				src: e.orig.src,
				dst: e.orig.dst,
				sport: e.orig.sport,
				dport: e.orig.dport,
				rsrc: e.reply.src,
				rdst: e.reply.dst,
				mark: e.mark,
				bytesOrig: e.bytesOrig,
				bytesReply: e.bytesReply,
			};
			send({ t: "tick", item });
		}
	}

	function onCtLine(line: string, fromDump: boolean) {
		const t = now();
		counters.ctLines++;
		if (!fromDump && !lineBucket.take(t)) {
			// events that are not read are events that are lost
			counters.dropped++;
			markLossy(t);
			return;
		}
		const parsed = parseConntrackLine(line);
		if (parsed === null) {
			if (
				line.trim() !== "" &&
				!/^(NOTICE|conntrack v|This message|Please)/.test(line)
			)
				counters.parseErrors++;
			return;
		}
		if ("kind" in parsed) {
			markLossy(t);
			void dump();
			return;
		}
		if (fromDump && parsed.event !== "DUMP") return;
		onConntrack(parsed);
	}

	// ---- packets ----

	function onPacket(rec: PcapRecord) {
		counters.packets++;
		const t = now();
		if (!packetBucket.take(t)) {
			counters.dropped++;
			return;
		}
		try {
			const link = linkLayer(rec);
			if (!link) return;
			if (link.ethertype === ETHERTYPE_ARP) {
				const m = parseArp(rec);
				if (m && fresh(`mac|${m.ip}|${m.mac}`, t))
					send({ t: "mac", ip: m.ip, mac: m.mac });
				return;
			}
			const p = parsePacket(rec);
			if (!p) return;
			if (p.proto === PROTO_ICMPV6) {
				const m = parseNd(rec);
				if (m && fresh(`mac|${m.ip}|${m.mac}`, t))
					send({ t: "mac", ip: m.ip, mac: m.mac });
				return;
			}
			if (p.proto !== PROTO_UDP && p.proto !== PROTO_TCP) return;
			if (p.sport === 53 || p.dport === 53) {
				const body = p.proto === PROTO_TCP ? dnsOverTcp(p.payload) : p.payload;
				// a segment without a whole message (an ACK, the middle of a transfer) is not a mistake
				if (!body || body.length === 0) return;
				const msg = parseDns(body);
				if (!msg) {
					counters.parseErrors++;
					return;
				}
				const ends = {
					srcIp: p.src,
					srcPort: p.sport ?? 0,
					dstIp: p.dst,
					dstPort: p.dport ?? 0,
				};
				if (!msg.qr) {
					matcher.query(ends, msg, t);
					return;
				}
				for (const o of matcher.answer(ends, msg, t) ?? [])
					if (fresh(`dns|${o.ip}|${o.name}|${o.queriedBy}`, t))
						send({
							t: "name",
							ip: o.ip,
							name: o.name,
							source: "dns",
							ttl: o.ttl,
							queriedBy: o.queriedBy,
						});
				return;
			}
			if (p.proto === PROTO_TCP && p.payload.length > 5) {
				const sni = parseClientHelloSni(p.payload);
				if (sni === "truncated") counters.tlsTruncated++;
				else if (sni && fresh(`tls|${p.dst}|${sni}`, t))
					send({
						t: "name",
						ip: p.dst,
						name: sni,
						source: "tls",
						ttl: TLS_NAME_TTL_S,
						queriedBy: p.src,
					});
			}
		} catch {
			counters.parseErrors++;
		}
	}

	// ---- connections to the units ----

	function lines(stream: Readable, onLine: (line: string) => void) {
		let pending = "";
		stream.setEncoding?.("utf8");
		stream.on("data", (chunk: string | Buffer) => {
			pending += chunk.toString();
			let nl = pending.indexOf("\n");
			while (nl >= 0) {
				onLine(pending.slice(0, nl));
				pending = pending.slice(nl + 1);
				nl = pending.indexOf("\n");
			}
			if (pending.length > MAX_LINE) {
				counters.parseErrors++;
				pending = "";
			}
		});
	}

	const isConnecting = (s: Readable): boolean =>
		(s as Readable & { connecting?: boolean }).connecting === true;

	function follow(kind: "ct" | "pcap") {
		let backoff = reconnect.minMs;
		let first = true;
		const attempt = () => {
			if (stopped) return;
			let stream: Readable;
			try {
				stream = source.connect(kind);
			} catch {
				setState(kind, "missing");
				later(attempt, backoff);
				backoff = Math.min(backoff * 2, reconnect.maxMs);
				return;
			}
			streams.add(stream);
			const startedAt = now();
			let up = false;
			let failure: string | undefined;
			const connected = () => {
				if (up) return;
				up = true;
				setState(kind, "connected");
				if (kind === "ct" && !first) {
					// events were missed while the unit was away: this window is a lower bound, and a dump starts over
					markLossy(now());
					void dump();
				}
				first = false;
			};
			const pcap = new PcapReader();
			if (kind === "ct") lines(stream, (l) => onCtLine(l, false));
			else
				stream.on("data", (chunk: Buffer) => {
					for (const rec of pcap.push(chunk)) onPacket(rec);
					if (pcap.failed) {
						counters.parseErrors++;
						stream.destroy();
					}
				});
			if (isConnecting(stream)) stream.once("connect", connected);
			else connected();
			stream.on("data", connected);
			stream.on("error", (e: NodeJS.ErrnoException) => {
				failure = e.code;
			});
			stream.once("close", () => {
				streams.delete(stream);
				if (stopped) return;
				const gone =
					!up &&
					(failure === "ENOENT" ||
						failure === "ECONNREFUSED" ||
						failure === "EACCES" ||
						failure === "EPERM");
				setState(kind, gone ? "missing" : "restarting");
				if (up && now() - startedAt > 10_000) backoff = reconnect.minMs;
				later(attempt, backoff);
				backoff = Math.min(backoff * 2, reconnect.maxMs);
			});
		};
		attempt();
	}

	function dump(): Promise<void> {
		if (dumping || stopped) return Promise.resolve();
		dumping = true;
		const started = now();
		let entries = 0;
		return new Promise<void>((resolve) => {
			// neo arms the next dump on dump-done, so every way a dump ends says it (I1)
			const done = (complete: boolean) => {
				// flows that were not in this dump and not seen since it began are over; a dump that was cut short (a timeout,
				// an error, or a connection that was refused at once) did not list them all, so it ends none (M3)
				if (complete && entries > 0)
					for (const [id, k] of known)
						if (k.seen < started - 1_000) known.delete(id);
				dumping = false;
				send({ t: "dump-done", entries });
				resolve();
			};
			source
				.dump()
				.then((stream) => {
					streams.add(stream);
					setState("ctdump", "connected");
					let cutShort = false;
					const timer = later(() => {
						cutShort = true;
						stream.destroy();
					}, dumpTimeoutMs);
					lines(stream, (l) => {
						entries++;
						onCtLine(l, true);
					});
					stream.once("close", (hadError?: boolean) => {
						clearTimeout(timer);
						timers.delete(timer);
						streams.delete(stream);
						done(!cutShort && hadError !== true);
					});
					stream.on("error", () => {
						cutShort = true;
					});
				})
				.catch(() => {
					setState("ctdump", "missing");
					done(false);
				});
		});
	}

	// ---- the window ----

	function flush() {
		const t = now();
		const w = agg.flush(t);
		if (w) for (const part of Aggregator.chunks(w)) send({ t: "agg", ...part });
		const c = {
			parseErrors: counters.parseErrors,
			dropped: counters.dropped + agg.overflowed + matcher.evicted,
			unmatchedDns: matcher.unmatched,
			tlsTruncated: counters.tlsTruncated,
			ctLines: counters.ctLines,
			packets: counters.packets,
		};
		const text = JSON.stringify(c);
		if (text !== lastCounters) {
			lastCounters = text;
			send({ t: "counters", ...c });
		}
		// remember no flow for longer than a dump cycle and a half
		later(flush, windowMs);
	}

	follow("ct");
	follow("pcap");
	later(flush, windowMs);
	// the first dump sets the baseline of the flows that are already running
	void dump();

	return {
		dump,
		stop() {
			stopped = true;
			for (const t of timers) clearTimeout(t);
			timers.clear();
			for (const s of streams) s.destroy();
			streams.clear();
		},
	};
}

// ---- the forked entry ----

function main() {
	const send = process.send?.bind(process);
	if (!send) return;
	let inflight = 0;
	const running = startChild({
		source: createSocketSource(),
		send: (msg) => {
			// a bounded queue to neo: when neo does not keep up, messages are dropped (and counted), not piled up
			if (inflight >= 1_000) return false;
			inflight++;
			send(msg, undefined, undefined, () => {
				inflight--;
			});
			return true;
		},
	});
	process.on("message", (m: unknown) => {
		const t = (m as { t?: string } | null)?.t;
		if (t === "dump") void running.dump();
		else if (t === "stop") {
			running.stop();
			process.exit(0);
		}
	});
	// neo went away: so does the child
	process.on("disconnect", () => {
		running.stop();
		process.exit(0);
	});
}

if (process.env.NEO_FLOWS_CHILD === "1" && typeof process.send === "function")
	main();
