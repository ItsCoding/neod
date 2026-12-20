// Builders for the packets the Network tab reads (docs/superpowers/specs/2026-11-23-network-flows-design.md, 3.4): pcap files in
// LINUX_SLL2, IPv4/IPv6, UDP/TCP, DNS, a TLS ClientHello, ARP and neighbour discovery. They exist for the parser tests and for
// the scripted flow source of the mock host, so both feed the same parsers as the real units do. Checksums are left at zero:
// the parsers do not look at them. Nothing here runs on the real host.

import { Buffer } from "node:buffer";

export const LINKTYPE_EN10MB = 1;
export const LINKTYPE_RAW = 101;
export const LINKTYPE_LINUX_SLL2 = 276;

export const ETHERTYPE_IPV4 = 0x0800;
export const ETHERTYPE_ARP = 0x0806;
export const ETHERTYPE_IPV6 = 0x86dd;

export function ipv4Bytes(address: string): Buffer {
	const parts = address.split(".").map(Number);
	if (parts.length !== 4 || parts.some((p) => !(p >= 0 && p <= 255)))
		throw new Error(`not an IPv4 address: ${address}`);
	return Buffer.from(parts);
}

export function ipv6Bytes(address: string): Buffer {
	const [head, tail, extra] = address.split("::");
	if (extra !== undefined) throw new Error(`not an IPv6 address: ${address}`);
	const groups = (s: string | undefined) =>
		s === undefined || s === "" ? [] : s.split(":");
	const a = groups(head);
	const b = groups(tail);
	const missing = 8 - a.length - b.length;
	if (tail === undefined ? a.length !== 8 : missing < 0)
		throw new Error(`not an IPv6 address: ${address}`);
	const all =
		tail === undefined ? a : [...a, ...Array(missing).fill("0"), ...b];
	const out = Buffer.alloc(16);
	all.forEach((g, i) => {
		out.writeUInt16BE(Number.parseInt(g, 16), i * 2);
	});
	return out;
}

export function macBytes(mac: string): Buffer {
	const parts = mac.split(":").map((p) => Number.parseInt(p, 16));
	if (parts.length !== 6 || parts.some((p) => !(p >= 0 && p <= 255)))
		throw new Error(`not a MAC address: ${mac}`);
	return Buffer.from(parts);
}

export function udpDatagram(
	sport: number,
	dport: number,
	payload: Buffer,
): Buffer {
	const h = Buffer.alloc(8);
	h.writeUInt16BE(sport, 0);
	h.writeUInt16BE(dport, 2);
	h.writeUInt16BE(8 + payload.length, 4);
	return Buffer.concat([h, payload]);
}

export function tcpSegment(
	sport: number,
	dport: number,
	payload: Buffer,
	opts: { flags?: number; seq?: number; ack?: number } = {},
): Buffer {
	const h = Buffer.alloc(20);
	h.writeUInt16BE(sport, 0);
	h.writeUInt16BE(dport, 2);
	h.writeUInt32BE(opts.seq ?? 1, 4);
	h.writeUInt32BE(opts.ack ?? 1, 8);
	h[12] = 5 << 4;
	h[13] = opts.flags ?? 0x18; // PSH, ACK
	h.writeUInt16BE(64240, 14);
	return Buffer.concat([h, payload]);
}

export function ipv4Packet(
	src: string,
	dst: string,
	proto: number,
	l4: Buffer,
): Buffer {
	const h = Buffer.alloc(20);
	h[0] = 0x45;
	h.writeUInt16BE(20 + l4.length, 2);
	h[8] = 64;
	h[9] = proto;
	ipv4Bytes(src).copy(h, 12);
	ipv4Bytes(dst).copy(h, 16);
	return Buffer.concat([h, l4]);
}

export function ipv6Packet(
	src: string,
	dst: string,
	nextHeader: number,
	l4: Buffer,
): Buffer {
	const h = Buffer.alloc(40);
	h[0] = 0x60;
	h.writeUInt16BE(l4.length, 4);
	h[6] = nextHeader;
	h[7] = 64;
	ipv6Bytes(src).copy(h, 8);
	ipv6Bytes(dst).copy(h, 24);
	return Buffer.concat([h, l4]);
}

/** A Linux cooked capture v2 frame (what `tcpdump -i any` writes): 20 bytes of header, then the network layer. */
export function sll2Frame(
	l3: Buffer,
	ethertype: number,
	opts: { ifindex?: number; mac?: string; packetType?: number } = {},
): Buffer {
	const h = Buffer.alloc(20);
	h.writeUInt16BE(ethertype, 0);
	h.writeUInt32BE(opts.ifindex ?? 2, 4);
	h.writeUInt16BE(1, 8); // ARPHRD_ETHER
	h[10] = opts.packetType ?? 0; // 0 = to us, 4 = outgoing
	h[11] = 6;
	macBytes(opts.mac ?? "02:00:00:00:00:01").copy(h, 12);
	return Buffer.concat([h, l3]);
}

export function ethernetFrame(
	l3: Buffer,
	ethertype: number,
	srcMac = "02:00:00:00:00:01",
	dstMac = "02:00:00:00:00:02",
): Buffer {
	const h = Buffer.alloc(14);
	macBytes(dstMac).copy(h, 0);
	macBytes(srcMac).copy(h, 6);
	h.writeUInt16BE(ethertype, 12);
	return Buffer.concat([h, l3]);
}

export interface PcapRecordInput {
	/** Milliseconds since the epoch. */
	ts: number;
	data: Buffer;
	/** The original length when the capture cut the packet (default: the data length). */
	origLen?: number;
}

export function pcapHeader(
	linkType: number = LINKTYPE_LINUX_SLL2,
	snaplen = 2048,
	bigEndian = false,
): Buffer {
	const h = Buffer.alloc(24);
	const w32 = (v: number, o: number) =>
		bigEndian ? h.writeUInt32BE(v, o) : h.writeUInt32LE(v, o);
	const w16 = (v: number, o: number) =>
		bigEndian ? h.writeUInt16BE(v, o) : h.writeUInt16LE(v, o);
	w32(0xa1b2c3d4, 0);
	w16(2, 4);
	w16(4, 6);
	w32(snaplen, 16);
	w32(linkType, 20);
	return h;
}

export function pcapRecord(r: PcapRecordInput, bigEndian = false): Buffer {
	const h = Buffer.alloc(16);
	const w32 = (v: number, o: number) =>
		bigEndian ? h.writeUInt32BE(v, o) : h.writeUInt32LE(v, o);
	w32(Math.floor(r.ts / 1000), 0);
	w32(Math.floor((r.ts % 1000) * 1000), 4);
	w32(r.data.length, 8);
	w32(r.origLen ?? r.data.length, 12);
	return Buffer.concat([h, r.data]);
}

export function pcapFile(
	records: PcapRecordInput[],
	linkType: number = LINKTYPE_LINUX_SLL2,
): Buffer {
	return Buffer.concat([
		pcapHeader(linkType),
		...records.map((r) => pcapRecord(r)),
	]);
}

// ---- DNS ----

const TYPE_CODES: Record<string, number> = { A: 1, CNAME: 5, AAAA: 28 };

function dnsName(name: string): Buffer {
	const labels = name.split(".").filter((l) => l !== "");
	return Buffer.concat([
		...labels.map((l) =>
			Buffer.concat([Buffer.from([l.length]), Buffer.from(l, "ascii")]),
		),
		Buffer.from([0]),
	]);
}

export interface DnsAnswerInput {
	name: string;
	type: "A" | "AAAA" | "CNAME";
	ttl: number;
	/** An address for A and AAAA, a name for CNAME. */
	data: string;
}

export function dnsMessage(m: {
	id: number;
	qr: boolean;
	rcode?: number;
	questions: { name: string; type: "A" | "AAAA" | "CNAME" }[];
	answers?: DnsAnswerInput[];
}): Buffer {
	const answers = m.answers ?? [];
	const h = Buffer.alloc(12);
	h.writeUInt16BE(m.id, 0);
	h.writeUInt16BE((m.qr ? 0x8180 : 0x0100) | (m.rcode ?? 0), 2);
	h.writeUInt16BE(m.questions.length, 4);
	h.writeUInt16BE(answers.length, 6);
	const parts: Buffer[] = [h];
	for (const q of m.questions) {
		const t = Buffer.alloc(4);
		t.writeUInt16BE(TYPE_CODES[q.type] ?? 0, 0);
		t.writeUInt16BE(1, 2);
		parts.push(dnsName(q.name), t);
	}
	for (const a of answers) {
		const data =
			a.type === "A"
				? ipv4Bytes(a.data)
				: a.type === "AAAA"
					? ipv6Bytes(a.data)
					: dnsName(a.data);
		const t = Buffer.alloc(10);
		t.writeUInt16BE(TYPE_CODES[a.type] ?? 0, 0);
		t.writeUInt16BE(1, 2);
		t.writeUInt32BE(a.ttl, 4);
		t.writeUInt16BE(data.length, 8);
		parts.push(dnsName(a.name), t, data);
	}
	return Buffer.concat(parts);
}

// ---- TLS ----

/** A TLS 1.3 style ClientHello record (one record, one handshake message). Without `sni` there is no server_name extension. */
export function clientHello(sni?: string, padding = 0): Buffer {
	const ext: Buffer[] = [];
	if (sni !== undefined) {
		const name = Buffer.from(sni, "ascii");
		const body = Buffer.alloc(5);
		body.writeUInt16BE(name.length + 3, 0);
		body[2] = 0;
		body.writeUInt16BE(name.length, 3);
		const e = Buffer.alloc(4);
		e.writeUInt16BE(0, 0);
		e.writeUInt16BE(body.length + name.length, 2);
		ext.push(e, body, name);
	}
	// supported_versions, so there is something after the name
	ext.push(Buffer.from([0x00, 0x2b, 0x00, 0x03, 0x02, 0x03, 0x04]));
	if (padding > 0) {
		const e = Buffer.alloc(4);
		e.writeUInt16BE(21, 0);
		e.writeUInt16BE(padding, 2);
		ext.push(e, Buffer.alloc(padding));
	}
	const extBytes = Buffer.concat(ext);
	const body = Buffer.concat([
		Buffer.from([0x03, 0x03]),
		Buffer.alloc(32, 7),
		Buffer.from([0]), // session id
		Buffer.from([0x00, 0x02, 0x13, 0x01]), // one cipher suite
		Buffer.from([0x01, 0x00]), // compression
		Buffer.from([extBytes.length >> 8, extBytes.length & 0xff]),
		extBytes,
	]);
	const hs = Buffer.concat([
		Buffer.from([
			0x01,
			(body.length >> 16) & 0xff,
			(body.length >> 8) & 0xff,
			body.length & 0xff,
		]),
		body,
	]);
	const rec = Buffer.from([0x16, 0x03, 0x01, hs.length >> 8, hs.length & 0xff]);
	return Buffer.concat([rec, hs]);
}

// ---- ARP and neighbour discovery ----

/** The 28 bytes of an ARP message for Ethernet and IPv4 (op 1 = request, 2 = reply). */
export function arpMessage(
	op: 1 | 2,
	senderMac: string,
	senderIp: string,
	targetMac: string,
	targetIp: string,
): Buffer {
	const b = Buffer.alloc(28);
	b.writeUInt16BE(1, 0);
	b.writeUInt16BE(0x0800, 2);
	b[4] = 6;
	b[5] = 4;
	b.writeUInt16BE(op, 6);
	macBytes(senderMac).copy(b, 8);
	ipv4Bytes(senderIp).copy(b, 14);
	macBytes(targetMac).copy(b, 18);
	ipv4Bytes(targetIp).copy(b, 24);
	return b;
}

/** An ICMPv6 neighbour solicitation (135, with the sender's MAC option) or advertisement (136, with the target MAC option). */
export function ndMessage(
	type: 135 | 136,
	target: string,
	mac?: string,
): Buffer {
	const head = Buffer.alloc(8);
	head[0] = type;
	if (type === 136) head[4] = 0x60; // solicited, override
	const opt =
		mac === undefined
			? Buffer.alloc(0)
			: Buffer.concat([Buffer.from([type === 135 ? 1 : 2, 1]), macBytes(mac)]);
	return Buffer.concat([head, ipv6Bytes(target), opt]);
}
