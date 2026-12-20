import { z } from "zod";

// The messages between the parser child and neo (docs/superpowers/specs/2026-11-23-network-flows-design.md, 3.4). The child
// reads untrusted network data, so neo treats what it sends as untrusted too: every message is checked against these
// schemas and an invalid one is dropped and counted.

const Ip = z.string().min(2).max(64);
const Ms = z.number().nonnegative();
const Count = z.number().int().nonnegative();

/** One line of a 5-second window: the tuple that conntrack saw (before attribution, which neo does), and what moved. */
export const AggRow = z.object({
	/** "tcp", "udp", "icmp", ... or "other": the row that collects the keys beyond the cap. */
	proto: z.string().max(12),
	/** The original tuple: who started it, to whom, to which port. */
	src: z.string().max(64),
	dst: z.string().max(64),
	dport: z.number().int().min(0).max(65535),
	/** The reply tuple's addresses: they differ from `dst`/`src` when NAT changed them (a published port, masquerading). */
	rsrc: z.string().max(64),
	rdst: z.string().max(64),
	/** The connmark that names the host service behind the flow, 0 when none. */
	mark: z.number().int().min(0).max(0xffffffff),
	/** Bytes from the initiator to the responder, and back. */
	bytesOrig: Ms,
	bytesReply: Ms,
	flows: Count,
	firstTs: Ms,
	lastTs: Ms,
});
export type AggRow = z.infer<typeof AggRow>;

export const MAX_ROWS_PER_MESSAGE = 500;

export const AggMsg = z.object({
	t: z.literal("agg"),
	window: Ms,
	lossy: z.boolean(),
	rows: z.array(AggRow).max(MAX_ROWS_PER_MESSAGE),
});

/** An address and a name for it: from a DNS answer that matched a query ("dns") or a ClientHello ("tls"). */
export const NameMsg = z.object({
	t: z.literal("name"),
	ip: Ip,
	name: z.string().min(1).max(253),
	source: z.enum(["dns", "tls"]),
	ttl: z.number().int().min(0).max(86_400),
	/** The source address of the query (or of the ClientHello): who asked, so the name is only verified for that owner. */
	queriedBy: Ip.nullable(),
});

export const MacMsg = z.object({
	t: z.literal("mac"),
	ip: Ip,
	mac: z.string().regex(/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/),
});

/** One flow event for the live ticker. */
export const TickItem = z.object({
	ts: Ms,
	event: z.enum(["NEW", "DESTROY"]),
	proto: z.string().max(12),
	src: z.string().max(64),
	dst: z.string().max(64),
	sport: z.number().int().min(0).max(65535),
	dport: z.number().int().min(0).max(65535),
	rsrc: z.string().max(64),
	rdst: z.string().max(64),
	mark: z.number().int().min(0).max(0xffffffff),
	bytesOrig: Ms,
	bytesReply: Ms,
});
export type TickItem = z.infer<typeof TickItem>;

export const TickMsg = z.object({ t: z.literal("tick"), item: TickItem });

/** Conntrack events were lost between `from` and `to`: the numbers of that window are a lower bound. */
export const LossyMsg = z.object({ t: z.literal("lossy"), from: Ms, to: Ms });

export const CountersMsg = z.object({
	t: z.literal("counters"),
	parseErrors: Count,
	dropped: Count,
	unmatchedDns: Count,
	tlsTruncated: Count,
	ctLines: Count,
	packets: Count,
});

export const SOURCE_KINDS = ["ct", "ctdump", "pcap"] as const;
export const SourceMsg = z.object({
	t: z.literal("source"),
	kind: z.enum(SOURCE_KINDS),
	state: z.enum(["connected", "restarting", "missing"]),
});

/** A conntrack dump was read to its end: this many entries. */
export const DumpDoneMsg = z.object({
	t: z.literal("dump-done"),
	entries: Count,
});

export const ChildMessage = z.discriminatedUnion("t", [
	AggMsg,
	NameMsg,
	MacMsg,
	TickMsg,
	LossyMsg,
	CountersMsg,
	SourceMsg,
	DumpDoneMsg,
]);
export type ChildMessage = z.infer<typeof ChildMessage>;
export type AggMessage = z.infer<typeof AggMsg>;
export type NameMessage = z.infer<typeof NameMsg>;
export type SourceMessage = z.infer<typeof SourceMsg>;
export type CountersMessage = z.infer<typeof CountersMsg>;

/** What neo says to the child. */
export const ParentMessage = z.discriminatedUnion("t", [
	z.object({ t: z.literal("dump") }),
	z.object({ t: z.literal("stop") }),
]);
export type ParentMessage = z.infer<typeof ParentMessage>;
