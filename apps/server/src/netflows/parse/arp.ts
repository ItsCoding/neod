import {
	ETHERTYPE_ARP,
	ETHERTYPE_IPV6,
	formatIPv4,
	formatIPv6,
	formatMac,
	linkLayer,
	PROTO_ICMPV6,
	parsePacket,
} from "./packet.js";
import type { PcapRecord } from "./pcap.js";

// Which MAC an IP address belongs to, from ARP (IPv4) and neighbour discovery (IPv6). It is how a flow's IP is tied to a VM
// (machines carry their MAC). The sender fields are what the sender claims: anyone on the LAN can claim any address, so the
// map is used to attribute a flow to a VM, never to name a destination. Nothing throws; a message that does not fit is null.

export interface IpMac {
	ip: string;
	mac: string;
}

const ZERO_MAC = "00:00:00:00:00:00";

/** An ARP request or reply for Ethernet and IPv4: the sender's address and MAC. A probe (sender 0.0.0.0) says nothing. */
export function parseArp(rec: PcapRecord): IpMac | null {
	try {
		const link = linkLayer(rec);
		if (!link || link.ethertype !== ETHERTYPE_ARP) return null;
		const b = link.l3;
		if (b.length < 28) return null;
		if (b.readUInt16BE(0) !== 1 || b.readUInt16BE(2) !== 0x0800) return null;
		if (b.readUInt8(4) !== 6 || b.readUInt8(5) !== 4) return null;
		const op = b.readUInt16BE(6);
		if (op !== 1 && op !== 2) return null;
		const mac = formatMac(b, 8);
		const ip = formatIPv4(b, 14);
		if (ip === "0.0.0.0" || mac === ZERO_MAC) return null;
		return { ip, mac };
	} catch {
		return null;
	}
}

/**
 * A neighbour solicitation (type 135: the sender's address and its link-layer address option) or advertisement (136: the
 * target address and its option). Without the option there is no MAC to learn.
 */
export function parseNd(rec: PcapRecord): IpMac | null {
	try {
		const link = linkLayer(rec);
		if (!link || link.ethertype !== ETHERTYPE_IPV6) return null;
		const p = parsePacket(rec);
		if (!p || p.proto !== PROTO_ICMPV6 || p.ipVer !== 6) return null;
		const m = p.payload;
		if (m.length < 24) return null;
		const type = m.readUInt8(0);
		if (type !== 135 && type !== 136) return null;
		const wanted = type === 135 ? 1 : 2;
		const ip = type === 135 ? p.src : formatIPv6(m, 8);
		// an unspecified source is a duplicate address check, not a claim
		if (ip === "::") return null;
		// options: type, length in units of 8 bytes
		let o = 24;
		while (o + 2 <= m.length) {
			const len = m.readUInt8(o + 1) * 8;
			if (len === 0 || o + len > m.length) return null;
			if (m.readUInt8(o) === wanted && len >= 8) {
				const mac = formatMac(m, o + 2);
				return mac === ZERO_MAC ? null : { ip, mac };
			}
			o += len;
		}
		return null;
	} catch {
		return null;
	}
}
