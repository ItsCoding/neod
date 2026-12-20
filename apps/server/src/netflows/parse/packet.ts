import {
	LINKTYPE_EN10MB,
	LINKTYPE_LINUX_SLL2,
	LINKTYPE_RAW,
	type PcapRecord,
} from "./pcap.js";

// Link layer, IPv4/IPv6 and UDP/TCP of a captured packet. IPv6 extension headers are not followed (the capture filter's
// offsets assume none): such a packet is "not parsed". Every length is checked against what was captured; nothing throws
// (a malformed packet gives null).

export const ETHERTYPE_IPV4 = 0x0800;
export const ETHERTYPE_ARP = 0x0806;
export const ETHERTYPE_VLAN = 0x8100;
export const ETHERTYPE_IPV6 = 0x86dd;

export const PROTO_ICMP = 1;
export const PROTO_TCP = 6;
export const PROTO_UDP = 17;
export const PROTO_ICMPV6 = 58;

export interface LinkLayer {
	ethertype: number;
	/** What follows the link-layer header. */
	l3: Buffer;
	/** The sender's MAC when the link layer carries one for a packet that arrived (not one the host sent). */
	mac?: string;
}

export interface ParsedPacket {
	ipVer: 4 | 6;
	src: string;
	dst: string;
	proto: number;
	sport?: number;
	dport?: number;
	/** The transport payload (TCP and UDP), or the ICMPv6 message. */
	payload: Buffer;
	mac?: string;
}

const hex = (b: Buffer, from: number, to: number) => {
	const parts: string[] = [];
	for (let i = from; i < to; i++)
		parts.push(b.readUInt8(i).toString(16).padStart(2, "0"));
	return parts.join(":");
};

export function formatMac(b: Buffer, offset = 0): string {
	return hex(b, offset, offset + 6);
}

export function formatIPv4(b: Buffer, offset: number): string {
	return `${b.readUInt8(offset)}.${b.readUInt8(offset + 1)}.${b.readUInt8(offset + 2)}.${b.readUInt8(offset + 3)}`;
}

/** RFC 5952: lower case, the longest run of two or more zero groups becomes "::". */
export function formatIPv6(b: Buffer, offset: number): string {
	const g: number[] = [];
	for (let i = 0; i < 8; i++) g.push(b.readUInt16BE(offset + i * 2));
	let bestStart = -1;
	let bestLen = 0;
	for (let i = 0; i < 8; ) {
		if (g[i] !== 0) {
			i++;
			continue;
		}
		let j = i;
		while (j < 8 && g[j] === 0) j++;
		if (j - i > bestLen) {
			bestStart = i;
			bestLen = j - i;
		}
		i = j;
	}
	if (bestLen < 2) return g.map((x) => x.toString(16)).join(":");
	const head = g
		.slice(0, bestStart)
		.map((x) => x.toString(16))
		.join(":");
	const tail = g
		.slice(bestStart + bestLen)
		.map((x) => x.toString(16))
		.join(":");
	return `${head}::${tail}`;
}

/** The link-layer header of a record: its ethertype, the network layer after it, and the sender's MAC when known. */
export function linkLayer(rec: PcapRecord): LinkLayer | null {
	const d = rec.data;
	if (rec.linkType === LINKTYPE_LINUX_SLL2) {
		if (d.length < 20) return null;
		const ethertype = d.readUInt16BE(0);
		const arphrd = d.readUInt16BE(8);
		const packetType = d.readUInt8(10);
		const addrLen = d.readUInt8(11);
		// packet type 4 is "sent by us": the address is then our own interface's, not a peer's
		const mac =
			arphrd === 1 && addrLen === 6 && packetType !== 4
				? formatMac(d, 12)
				: undefined;
		return { ethertype, l3: d.subarray(20), mac };
	}
	if (rec.linkType === LINKTYPE_EN10MB) {
		if (d.length < 14) return null;
		let ethertype = d.readUInt16BE(12);
		let offset = 14;
		for (let tags = 0; ethertype === ETHERTYPE_VLAN && tags < 2; tags++) {
			if (d.length < offset + 4) return null;
			ethertype = d.readUInt16BE(offset + 2);
			offset += 4;
		}
		return { ethertype, l3: d.subarray(offset), mac: formatMac(d, 6) };
	}
	if (rec.linkType === LINKTYPE_RAW) {
		if (d.length < 1) return null;
		const version = d.readUInt8(0) >> 4;
		if (version === 4) return { ethertype: ETHERTYPE_IPV4, l3: d };
		if (version === 6) return { ethertype: ETHERTYPE_IPV6, l3: d };
		return null;
	}
	return null;
}

export function parsePacket(rec: PcapRecord): ParsedPacket | null {
	try {
		const link = linkLayer(rec);
		if (!link) return null;
		let parsed: Omit<ParsedPacket, "mac"> | null = null;
		if (link.ethertype === ETHERTYPE_IPV4) parsed = parseIPv4(link.l3);
		else if (link.ethertype === ETHERTYPE_IPV6) parsed = parseIPv6(link.l3);
		return parsed ? { ...parsed, mac: link.mac } : null;
	} catch {
		return null;
	}
}

function parseIPv4(b: Buffer): Omit<ParsedPacket, "mac"> | null {
	if (b.length < 20 || b.readUInt8(0) >> 4 !== 4) return null;
	const ihl = (b.readUInt8(0) & 0x0f) * 4;
	if (ihl < 20 || b.length < ihl) return null;
	const total = b.readUInt16BE(2);
	if (total < ihl) return null;
	// a capture cut at the snaplen is shorter than the packet says: use what is there
	const end = Math.min(total, b.length);
	const fragment = b.readUInt16BE(6) & 0x1fff;
	// the transport header is only in the first fragment
	if (fragment !== 0) return null;
	const proto = b.readUInt8(9);
	const src = formatIPv4(b, 12);
	const dst = formatIPv4(b, 16);
	return transport(4, src, dst, proto, b.subarray(ihl, end));
}

function parseIPv6(b: Buffer): Omit<ParsedPacket, "mac"> | null {
	if (b.length < 40 || b.readUInt8(0) >> 4 !== 6) return null;
	const payloadLength = b.readUInt16BE(4);
	const next = b.readUInt8(6);
	// no extension headers: hop-by-hop, routing, fragment, destination options and the rest are not followed
	if (next !== PROTO_TCP && next !== PROTO_UDP && next !== PROTO_ICMPV6)
		return null;
	const end = Math.min(40 + payloadLength, b.length);
	return transport(
		6,
		formatIPv6(b, 8),
		formatIPv6(b, 24),
		next,
		b.subarray(40, end),
	);
}

function transport(
	ipVer: 4 | 6,
	src: string,
	dst: string,
	proto: number,
	l4: Buffer,
): Omit<ParsedPacket, "mac"> | null {
	if (proto === PROTO_UDP) {
		if (l4.length < 8) return null;
		const length = l4.readUInt16BE(4);
		if (length < 8) return null;
		return {
			ipVer,
			src,
			dst,
			proto,
			sport: l4.readUInt16BE(0),
			dport: l4.readUInt16BE(2),
			payload: l4.subarray(8, Math.min(length, l4.length)),
		};
	}
	if (proto === PROTO_TCP) {
		if (l4.length < 20) return null;
		const offset = (l4.readUInt8(12) >> 4) * 4;
		if (offset < 20 || offset > l4.length) return null;
		return {
			ipVer,
			src,
			dst,
			proto,
			sport: l4.readUInt16BE(0),
			dport: l4.readUInt16BE(2),
			payload: l4.subarray(offset),
		};
	}
	if (proto === PROTO_ICMPV6) return { ipVer, src, dst, proto, payload: l4 };
	return { ipVer, src, dst, proto, payload: Buffer.alloc(0) };
}
