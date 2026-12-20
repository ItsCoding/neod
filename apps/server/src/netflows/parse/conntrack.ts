import { isIP } from "node:net";

// The text of `conntrack -E -e NEW,DESTROY -o extended,timestamp,id` and `conntrack -L -o extended,timestamp,id`, one line
// each. Examples (conntrack-tools 1.4.8):
//   [1795398259.750639]	    [NEW] ipv4     2 tcp      6 120 SYN_SENT src=172.17.0.2 dst=1.2.3.4 sport=43892 dport=80 [UNREPLIED] src=1.2.3.4 dst=172.17.0.2 sport=80 dport=43892 mark=20 id=2230224733
//   [1795398261.063401]	[DESTROY] ipv4     2 tcp      6 118 TIME_WAIT src=... sport=.. dport=.. packets=6 bytes=395 src=... packets=5 bytes=1234 [ASSURED] mark=20 delta-time=2 id=2230224733 [USERSPACE] portid=4264353675
//   ipv4     2 icmp     1 28 src=172.17.0.2 dst=1.1.1.1 type=8 code=0 id=35972 packets=1 bytes=84 src=1.1.1.1 dst=172.17.0.2 type=0 code=0 id=35972 packets=1 bytes=84 mark=20 delta-time=2 use=1 id=3637554486
// The first tuple is the original direction, the second the reply. A key=value that follows "code=" belongs to the ICMP tuple
// (its id is the echo id); the other id= is the conntrack id. `mark=` is decimal. The text is produced by a stock binary, but
// it is still read as untrusted: every field is checked, and a line that does not fit is null.

export interface CtTuple {
	src: string;
	dst: string;
	sport: number;
	dport: number;
}

export interface CtEvent {
	event: "NEW" | "DESTROY" | "DUMP";
	ipVer: 4 | 6;
	/** The conntrack id: stable for the life of the entry (a 32-bit number). */
	id: number;
	/** "tcp", "udp", "icmp", "icmpv6", or the protocol number as text. */
	proto: string;
	orig: CtTuple;
	reply: CtTuple;
	bytesOrig: number;
	bytesReply: number;
	packetsOrig: number;
	packetsReply: number;
	/** The connmark (decimal in the text). */
	mark: number;
	/** The event time in ms since the epoch (events only). */
	ts?: number;
	/** Start and end of the flow in ms since the epoch: for DESTROY, the end is the event time and the start is `delta-time` before it. */
	start?: number;
	stop?: number;
	/** Seconds the entry has lived, when the line says (needs nf_conntrack_timestamp). */
	deltaTime?: number;
	/** Whether the entry saw a reply (a "[UNREPLIED]" entry did not). */
	replied: boolean;
}

export interface CtEnobufs {
	kind: "enobufs";
}

const MAX_LINE = 4096;
const PROTOS = new Set([
	"tcp",
	"udp",
	"icmp",
	"icmpv6",
	"udplite",
	"sctp",
	"dccp",
	"gre",
]);

const num = (s: string | undefined): number | null => {
	if (s === undefined || !/^\d{1,16}$/.test(s)) return null;
	const n = Number(s);
	return Number.isSafeInteger(n) ? n : null;
};

export function parseConntrackLine(line: string): CtEvent | CtEnobufs | null {
	try {
		if (line.length === 0 || line.length > MAX_LINE) return null;
		if (line.includes("ENOBUFS")) return { kind: "enobufs" };
		let rest = line.trim();
		let ts: number | undefined;
		const stamp = /^\[(\d{9,11})\.(\d{6})\]\s+/.exec(rest);
		if (stamp) {
			ts = Number(stamp[1]) * 1000 + Number(stamp[2]) / 1000;
			rest = rest.slice(stamp[0].length);
		}
		let event: CtEvent["event"] = "DUMP";
		const tag = /^\[(NEW|DESTROY|UPDATE)\]\s+/.exec(rest);
		if (tag) {
			if (tag[1] === "UPDATE") return null;
			event = tag[1] as "NEW" | "DESTROY";
			rest = rest.slice(tag[0].length);
		}
		// an event line has a time stamp and a tag, a dump line neither
		if ((event === "DUMP") !== (ts === undefined)) return null;

		const tokens = rest.split(/\s+/);
		const family = tokens[0];
		if (family !== "ipv4" && family !== "ipv6") return null;
		// ipv4 2 tcp 6 <timeout> [STATE] src=...
		const proto = tokens[2];
		if (!proto || !/^[a-z0-9]{1,12}$/.test(proto)) return null;
		const protoNumber = tokens[3] ?? "";
		const protoName = PROTOS.has(proto)
			? proto
			: num(protoNumber) === null
				? null
				: protoNumber;
		if (protoName === null) return null;

		const orig: CtTuple = { src: "", dst: "", sport: 0, dport: 0 };
		const reply: CtTuple = { src: "", dst: "", sport: 0, dport: 0 };
		const tuples = [orig, reply] as const;
		const current = (): CtTuple | null =>
			side === 0 ? orig : side === 1 ? reply : null;
		const bytes = [0, 0];
		const packets = [0, 0];
		let side = -1;
		let mark = 0;
		let id: number | null = null;
		let deltaTime: number | undefined;
		let replied = true;
		let previous = "";
		for (const token of tokens.slice(4)) {
			if (token === "[UNREPLIED]") {
				replied = false;
				previous = token;
				continue;
			}
			const eq = token.indexOf("=");
			if (eq > 0) {
				const key = token.slice(0, eq);
				const value = token.slice(eq + 1);
				switch (key) {
					case "src":
						side++;
						if (side > 1) return null;
						(side === 0 ? orig : reply).src = value;
						break;
					case "dst":
						if (side < 0) return null;
						(current() ?? orig).dst = value;
						break;
					case "sport":
					case "dport": {
						if (side < 0) return null;
						const n = num(value);
						if (n === null || n > 65535) return null;
						const t = current();
						if (!t) return null;
						if (key === "sport") t.sport = n;
						else t.dport = n;
						break;
					}
					case "packets":
					case "bytes": {
						if (side < 0) return null;
						const n = num(value);
						if (n === null) return null;
						if (key === "packets") packets[side] = n;
						else bytes[side] = n;
						break;
					}
					case "mark": {
						const n = num(value);
						if (n === null || n > 0xffffffff) return null;
						mark = n;
						break;
					}
					case "delta-time": {
						const n = num(value);
						if (n !== null) deltaTime = n;
						break;
					}
					case "id":
						// the echo id of an ICMP tuple follows its code=
						if (!previous.startsWith("code=")) {
							const n = num(value);
							if (n === null || n > 0xffffffff) return null;
							id = n;
						}
						break;
					default:
						break;
				}
			}
			previous = token;
		}
		if (side !== 1 || id === null) return null;
		for (const t of tuples) {
			if (isIP(t.src) === 0 || isIP(t.dst) === 0) return null;
		}
		const ipVer = family === "ipv4" ? 4 : 6;
		if (isIP(orig.src) !== ipVer || isIP(reply.src) !== ipVer) return null;

		const out: CtEvent = {
			event,
			ipVer,
			id,
			proto: protoName,
			orig,
			reply,
			bytesOrig: bytes[0] ?? 0,
			bytesReply: bytes[1] ?? 0,
			packetsOrig: packets[0] ?? 0,
			packetsReply: packets[1] ?? 0,
			mark,
			replied,
		};
		if (ts !== undefined) out.ts = ts;
		if (deltaTime !== undefined) out.deltaTime = deltaTime;
		if (event === "NEW" && ts !== undefined) out.start = ts;
		if (event === "DESTROY" && ts !== undefined) {
			out.stop = ts;
			if (deltaTime !== undefined) out.start = ts - deltaTime * 1000;
		}
		return out;
	} catch {
		return null;
	}
}
