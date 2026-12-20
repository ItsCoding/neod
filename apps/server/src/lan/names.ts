import { isIPv4 } from "node:net";
import type { LanDriver } from "@neo/host";

// Names of LAN devices that come from the network itself. Whoever sits on the LAN can answer with anything, so every name is
// cleaned before it is kept (control, format and line-separator characters out, at most 63 characters) and shown as text only.
// The DNS and NetBIOS readers check every length against the buffer and never throw; a message that breaks a rule is null.

export const MAX_NAME_LENGTH = 63;
const DNS_TYPE_PTR = 12;
const NBSTAT = 0x0021;
const MAX_POINTER_HOPS = 16;
const MAX_WIRE_NAME = 255;

export type NameSource = "dns" | "mdns" | "netbios";

/** Trim, remove control and format characters (bidi overrides included), drop a trailing dot and `.local`, at most 63 characters. */
export function cleanName(raw: string): string | null {
	let name = raw
		.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
		.trim()
		.replace(/\.+$/, "");
	name = name.replace(/\.local$/i, "").trim();
	name = Array.from(name).slice(0, MAX_NAME_LENGTH).join("").trim();
	return name === "" ? null : name;
}

// ---- DNS wire format (reverse PTR over unicast mDNS) ----

function reverseName(ip: string): string {
	return `${ip.split(".").reverse().join(".")}.in-addr.arpa`;
}

function encodeName(name: string): number[] {
	const out: number[] = [];
	for (const label of name.split(".")) {
		out.push(label.length, ...Buffer.from(label, "latin1"));
	}
	out.push(0);
	return out;
}

/** A DNS query for the PTR record of an IPv4 address, to be sent to its port 5353 (a legacy unicast mDNS query). */
export function mdnsQuery(ip: string): Uint8Array {
	if (!isIPv4(ip)) throw new Error("not an IPv4 address");
	return Uint8Array.from([
		0x6e,
		0x65, // id
		0,
		0, // flags: standard query
		0,
		1,
		0,
		0,
		0,
		0,
		0,
		0,
		...encodeName(reverseName(ip)),
		0,
		DNS_TYPE_PTR,
		0,
		1,
	]);
}

/** A name at `start` (labels, at most 16 compression pointers, at most 255 bytes on the wire); text is decoded as UTF-8. */
function readName(
	b: Buffer,
	start: number,
): { name: string; next: number } | null {
	const labels: string[] = [];
	let offset = start;
	let next = -1;
	let hops = 0;
	let wire = 1;
	for (;;) {
		if (offset >= b.length) return null;
		const len = b.readUInt8(offset);
		if (len === 0) {
			if (next < 0) next = offset + 1;
			return { name: labels.join("."), next };
		}
		const kind = len & 0xc0;
		if (kind === 0xc0) {
			if (offset + 1 >= b.length) return null;
			if (next < 0) next = offset + 2;
			if (++hops > MAX_POINTER_HOPS) return null;
			offset = ((len & 0x3f) << 8) | b.readUInt8(offset + 1);
			if (offset >= b.length) return null;
			continue;
		}
		if (kind !== 0) return null;
		if (offset + 1 + len > b.length) return null;
		wire += 1 + len;
		if (wire > MAX_WIRE_NAME) return null;
		labels.push(b.toString("utf8", offset + 1, offset + 1 + len));
		offset += 1 + len;
	}
}

/** The host name in the first PTR answer of a DNS message (`macbook.local` becomes `macbook`); null when there is none. */
export function parseMdnsPtr(bytes: Uint8Array): string | null {
	try {
		const b = Buffer.from(bytes);
		if (b.length < 12) return null;
		const flags = b.readUInt16BE(2);
		if ((flags & 0x8000) === 0 || (flags & 0x0f) !== 0) return null; // a response without an error
		const qd = b.readUInt16BE(4);
		const an = b.readUInt16BE(6);
		if (qd > 8 || an > 64) return null;
		let offset = 12;
		for (let i = 0; i < qd; i++) {
			const n = readName(b, offset);
			if (!n || n.next + 4 > b.length) return null;
			offset = n.next + 4;
		}
		for (let i = 0; i < an; i++) {
			const n = readName(b, offset);
			if (!n || n.next + 10 > b.length) return null;
			const type = b.readUInt16BE(n.next);
			const rdlength = b.readUInt16BE(n.next + 8);
			const rdata = n.next + 10;
			if (rdata + rdlength > b.length) return null;
			if (type === DNS_TYPE_PTR) {
				const target = readName(b, rdata);
				if (!target || target.next > rdata + rdlength) return null;
				return cleanName(target.name);
			}
			offset = rdata + rdlength;
		}
		return null;
	} catch {
		return null;
	}
}

// ---- NetBIOS node status (UDP 137) ----

/** A node status request for the wildcard name `*`: asks a host for the names it has registered. */
export function netbiosQuery(): Uint8Array {
	return Uint8Array.from([
		0x6e,
		0x65, // id
		0,
		0, // flags
		0,
		1,
		0,
		0,
		0,
		0,
		0,
		0,
		0x20,
		...Buffer.from(`CK${"A".repeat(30)}`, "latin1"), // "*" and 15 zero bytes, first-level encoded
		0,
		0,
		NBSTAT,
		0,
		1,
	]);
}

/** The first unique name with suffix 0x00 (the workstation name) of a node status answer. */
export function parseNetbiosName(bytes: Uint8Array): string | null {
	try {
		const b = Buffer.from(bytes);
		if (b.length < 12) return null;
		if ((b.readUInt16BE(2) & 0x8000) === 0) return null;
		const qd = b.readUInt16BE(4);
		const an = b.readUInt16BE(6);
		if (qd > 1 || an < 1) return null;
		let offset = 12;
		const skipName = (): boolean => {
			// a NetBIOS name is one 0x20 label of 32 characters and a root label, or a pointer
			const first = b[offset];
			if (first === undefined) return false;
			if ((first & 0xc0) === 0xc0) {
				offset += 2;
				return true;
			}
			if (first !== 0x20 || offset + 34 > b.length) return false;
			offset += 34;
			return true;
		};
		if (qd === 1) {
			if (!skipName()) return null;
			offset += 4;
		}
		if (!skipName()) return null;
		if (offset + 10 > b.length) return null;
		if (b.readUInt16BE(offset) !== NBSTAT) return null;
		const rdlength = b.readUInt16BE(offset + 8);
		offset += 10;
		if (offset + rdlength > b.length || rdlength < 1) return null;
		const count = b.readUInt8(offset);
		offset += 1;
		for (let i = 0; i < count; i++) {
			if (offset + 18 > b.length) return null;
			const suffix = b.readUInt8(offset + 15);
			const flags = b.readUInt16BE(offset + 16);
			const group = (flags & 0x8000) !== 0;
			if (suffix === 0x00 && !group) {
				return cleanName(b.toString("latin1", offset, offset + 15));
			}
			offset += 18;
		}
		return null;
	} catch {
		return null;
	}
}

// ---- the lookup ----

export interface NameLookupDeps {
	reverse(ip: string): Promise<string[]>;
	query: LanDriver["query"];
	/** Per step (default 1000). */
	timeoutMs?: number;
}

/** A promise that gives `fallback` when it fails or takes longer than `ms`. */
async function within<T>(
	promise: Promise<T>,
	ms: number,
	fallback: T,
): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			promise.catch(() => fallback),
			new Promise<T>((resolve) => {
				timer = setTimeout(() => resolve(fallback), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The name of a device by its address, in this order: reverse DNS at the host's resolver, a unicast mDNS reverse query
 * (port 5353), a NetBIOS node status (port 137). Each step has one second; the first usable name wins.
 */
export async function lookupName(
	ip: string,
	deps: NameLookupDeps,
): Promise<{ name: string; source: NameSource } | null> {
	if (!isIPv4(ip)) return null;
	const timeoutMs = deps.timeoutMs ?? 1000;

	const ptrs = await within(deps.reverse(ip), timeoutMs, [] as string[]);
	for (const raw of ptrs) {
		const name = cleanName(raw);
		if (name) return { name, source: "dns" };
	}

	const mdns = await within(
		deps.query({
			to: ip,
			port: 5353,
			payload: mdnsQuery(ip),
			timeoutMs,
		}),
		timeoutMs + 200,
		null,
	);
	const mdnsName = mdns ? parseMdnsPtr(mdns) : null;
	if (mdnsName) return { name: mdnsName, source: "mdns" };

	const netbios = await within(
		deps.query({
			to: ip,
			port: 137,
			payload: netbiosQuery(),
			timeoutMs,
		}),
		timeoutMs + 200,
		null,
	);
	const netbiosName = netbios ? parseNetbiosName(netbios) : null;
	if (netbiosName) return { name: netbiosName, source: "netbios" };
	return null;
}
