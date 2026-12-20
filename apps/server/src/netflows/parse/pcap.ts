// The pcap stream of neo-flows-pcap@.service (tcpdump -w -). Parsed in the parser child, which has no capabilities: every
// length comes from the wire, so every one is checked before a buffer is cut with it. A stream that breaks the rules is
// refused as a whole (`failed` says why) and the child reconnects; nothing here throws.

export const LINKTYPE_EN10MB = 1;
export const LINKTYPE_RAW = 101;
export const LINKTYPE_LINUX_SLL2 = 276;

/** A record is never longer than this (the unit's snaplen is 2048; a header that says more is not tcpdump). */
export const PCAP_MAX_RECORD = 65_535;

export interface PcapRecord {
	/** Milliseconds since the epoch. */
	ts: number;
	/** The interface index of a LINUX_SLL2 record, else 0. */
	ifindex: number;
	linkType: number;
	/** The packet as captured, starting with the link-layer header. */
	data: Buffer;
	/** The length on the wire; larger than data.length when the capture cut it. */
	origLen: number;
}

const KNOWN_LINKTYPES = new Set([
	LINKTYPE_EN10MB,
	LINKTYPE_RAW,
	LINKTYPE_LINUX_SLL2,
]);

export class PcapReader {
	private pending: Buffer = Buffer.alloc(0);
	private header: {
		le: boolean;
		nano: boolean;
		linkType: number;
		snaplen: number;
	} | null = null;
	/** Why the stream was refused, or null. After this, `push` returns nothing. */
	failed: string | null = null;

	/** Adds a chunk of the stream; returns the records that are complete now. */
	push(chunk: Buffer): PcapRecord[] {
		if (this.failed) return [];
		this.pending =
			this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
		const out: PcapRecord[] = [];
		try {
			let offset = 0;
			if (!this.header) {
				if (this.pending.length < 24) return out;
				if (!this.readHeader(this.pending)) return out;
				offset = 24;
			}
			const h = this.header;
			if (!h) return out;
			for (;;) {
				if (this.pending.length - offset < 16) break;
				const rd = (o: number) =>
					h.le
						? this.pending.readUInt32LE(offset + o)
						: this.pending.readUInt32BE(offset + o);
				const sec = rd(0);
				const frac = rd(4);
				const incl = rd(8);
				const orig = rd(12);
				if (incl > PCAP_MAX_RECORD) {
					this.fail(`a record of ${incl} bytes`);
					return out;
				}
				if (this.pending.length - offset - 16 < incl) break;
				const data = this.pending.subarray(offset + 16, offset + 16 + incl);
				offset += 16 + incl;
				// a zero-length record is legal pcap and carries nothing; it is passed on and the packet parser refuses it
				out.push({
					ts: sec * 1000 + (h.nano ? frac / 1e6 : frac / 1e3),
					ifindex:
						h.linkType === LINKTYPE_LINUX_SLL2 && data.length >= 8
							? data.readUInt32BE(4)
							: 0,
					linkType: h.linkType,
					data,
					origLen: orig,
				});
			}
			this.pending = this.pending.subarray(offset);
			if (this.pending.length > 16 + PCAP_MAX_RECORD)
				this.fail("an unfinished record that is too long");
		} catch {
			this.fail("unreadable data");
		}
		return out;
	}

	private readHeader(b: Buffer): boolean {
		const magic = b.readUInt32LE(0);
		let le: boolean;
		let nano: boolean;
		if (magic === 0xa1b2c3d4) {
			le = true;
			nano = false;
		} else if (magic === 0xa1b23c4d) {
			le = true;
			nano = true;
		} else if (magic === 0xd4c3b2a1) {
			le = false;
			nano = false;
		} else if (magic === 0x4d3cb2a1) {
			le = false;
			nano = true;
		} else {
			this.fail("not a pcap stream");
			return false;
		}
		const snaplen = le ? b.readUInt32LE(16) : b.readUInt32BE(16);
		// the link type is the low 28 bits of the last word (the top bits are flags of newer files)
		const linkType =
			(le ? b.readUInt32LE(20) : b.readUInt32BE(20)) & 0x0fffffff;
		if (!KNOWN_LINKTYPES.has(linkType)) {
			this.fail(`link type ${linkType}`);
			return false;
		}
		this.header = { le, nano, linkType, snaplen };
		return true;
	}

	private fail(reason: string) {
		this.failed = reason;
		this.pending = Buffer.alloc(0);
	}
}
