import { formatIPv4, formatIPv6 } from "./packet.js";

// A DNS message (the payload of a UDP datagram; for TCP, `dnsOverTcp` strips the length prefix first). Queries and answers
// of type A, AAAA and CNAME are read; other records are skipped. Any message can be forged by whoever sits on the network,
// so: every length is checked against the buffer, a name follows at most 16 compression pointers and is at most 255 bytes
// long on the wire, and the number of records is capped. A message that breaks a rule is null; nothing throws.

export const DNS_MAX_POINTER_HOPS = 16;
export const DNS_MAX_NAME = 255;
const MAX_QUESTIONS = 8;
const MAX_ANSWERS = 64;

export interface DnsQuestion {
	name: string;
	type: number;
}
export interface DnsAnswer {
	name: string;
	type: number;
	ttl: number;
	/** An address, for A and AAAA. */
	addr?: string;
	/** The target name, for CNAME. */
	cname?: string;
}
export interface DnsMessage {
	id: number;
	/** True for a response. */
	qr: boolean;
	rcode: number;
	questions: DnsQuestion[];
	answers: DnsAnswer[];
}

export const DNS_TYPE_A = 1;
export const DNS_TYPE_CNAME = 5;
export const DNS_TYPE_AAAA = 28;

/** The DNS message in a TCP segment: it starts with a two-byte length, and has to be whole within the segment. */
export function dnsOverTcp(payload: Buffer): Buffer | null {
	if (payload.length < 2) return null;
	const length = payload.readUInt16BE(0);
	if (length < 12 || payload.length < 2 + length) return null;
	return payload.subarray(2, 2 + length);
}

/**
 * Reads a name at `start`. Returns the dotted name (lower case, no trailing dot; "" for the root) and the offset after the
 * name in the record that it starts in (a pointer ends it).
 */
function readName(
	b: Buffer,
	start: number,
): { name: string; next: number } | null {
	const labels: string[] = [];
	let offset = start;
	let next = -1;
	let hops = 0;
	let wire = 1; // the root label
	for (;;) {
		if (offset >= b.length) return null;
		const len = b.readUInt8(offset);
		if (len === 0) {
			if (next < 0) next = offset + 1;
			break;
		}
		const kind = len & 0xc0;
		if (kind === 0xc0) {
			if (offset + 1 >= b.length) return null;
			const target = ((len & 0x3f) << 8) | b.readUInt8(offset + 1);
			if (next < 0) next = offset + 2;
			if (++hops > DNS_MAX_POINTER_HOPS) return null;
			if (target >= b.length) return null;
			offset = target;
			continue;
		}
		if (kind !== 0) return null; // 0x40 and 0x80 are not defined
		if (offset + 1 + len > b.length) return null;
		wire += 1 + len;
		if (wire > DNS_MAX_NAME) return null;
		const label = b.toString("latin1", offset + 1, offset + 1 + len);
		// what a hostname may hold, plus "_" (service names); anything else is not a name to show
		if (!/^[A-Za-z0-9_-]+$/.test(label)) return null;
		labels.push(label.toLowerCase());
		offset += 1 + len;
	}
	return { name: labels.join("."), next };
}

export function parseDns(b: Buffer): DnsMessage | null {
	try {
		if (b.length < 12) return null;
		const flags = b.readUInt16BE(2);
		const qd = b.readUInt16BE(4);
		const an = b.readUInt16BE(6);
		if (qd > MAX_QUESTIONS || an > MAX_ANSWERS) return null;
		const opcode = (flags >> 11) & 0x0f;
		if (opcode !== 0) return null;
		let offset = 12;
		const questions: DnsQuestion[] = [];
		for (let i = 0; i < qd; i++) {
			const n = readName(b, offset);
			if (!n || n.next + 4 > b.length) return null;
			questions.push({ name: n.name, type: b.readUInt16BE(n.next) });
			offset = n.next + 4;
		}
		const answers: DnsAnswer[] = [];
		for (let i = 0; i < an; i++) {
			const n = readName(b, offset);
			if (!n || n.next + 10 > b.length) return null;
			const type = b.readUInt16BE(n.next);
			const ttl = b.readUInt32BE(n.next + 4);
			const rdlength = b.readUInt16BE(n.next + 8);
			const rdata = n.next + 10;
			if (rdata + rdlength > b.length) return null;
			const answer: DnsAnswer = { name: n.name, type, ttl };
			if (type === DNS_TYPE_A) {
				if (rdlength !== 4) return null;
				answer.addr = formatIPv4(b, rdata);
			} else if (type === DNS_TYPE_AAAA) {
				if (rdlength !== 16) return null;
				answer.addr = formatIPv6(b, rdata);
			} else if (type === DNS_TYPE_CNAME) {
				const target = readName(b, rdata);
				if (!target || target.next > rdata + rdlength) return null;
				answer.cname = target.name;
			}
			answers.push(answer);
			offset = rdata + rdlength;
		}
		return {
			id: b.readUInt16BE(0),
			qr: (flags & 0x8000) !== 0,
			rcode: flags & 0x0f,
			questions,
			answers,
		};
	} catch {
		return null;
	}
}
