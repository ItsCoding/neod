// The server name of a TLS ClientHello (the payload of a TCP segment that the capture filter passed: a handshake record whose
// message is a ClientHello). Any host can send such a segment, so the name is checked as a hostname and every length is
// checked against what was captured. A ClientHello that does not fit the segment (post-quantum key shares make it about 1.7 KB;
// the capture is cut at 2048 bytes) gives "truncated" unless the name was already inside what was captured: that is "no name",
// not an error.

const MAX_HOSTNAME = 253;
const HOSTNAME =
	/^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*$/;

export function parseClientHelloSni(b: Buffer): string | null | "truncated" {
	try {
		// record header: type 22 (handshake), version 3.x, length
		if (b.length < 5 || b.readUInt8(0) !== 0x16 || b.readUInt8(1) !== 0x03)
			return null;
		// handshake header: type 1 (ClientHello), 24-bit length
		if (b.length < 9) return "truncated";
		if (b.readUInt8(5) !== 0x01) return null;
		let o = 9;
		const need = (n: number): boolean => o + n <= b.length;
		// version (2), random (32)
		if (!need(34)) return "truncated";
		o += 34;
		// session id
		if (!need(1)) return "truncated";
		o += 1 + b.readUInt8(o);
		// cipher suites
		if (!need(2)) return "truncated";
		o += 2 + b.readUInt16BE(o);
		// compression methods
		if (!need(1)) return "truncated";
		o += 1 + b.readUInt8(o);
		// extensions
		if (!need(2)) return "truncated";
		const extLength = b.readUInt16BE(o);
		o += 2;
		const extEnd = o + extLength;
		while (o + 4 <= extEnd) {
			if (!need(4)) return "truncated";
			const type = b.readUInt16BE(o);
			const length = b.readUInt16BE(o + 2);
			o += 4;
			if (type === 0) {
				// server_name: list length (2), name type (1), name length (2), name
				if (!need(5)) return "truncated";
				if (b.readUInt8(o + 2) !== 0) return null;
				const nameLength = b.readUInt16BE(o + 3);
				if (nameLength === 0 || nameLength > MAX_HOSTNAME) return null;
				if (!need(5 + nameLength)) return "truncated";
				return hostname(b.toString("latin1", o + 5, o + 5 + nameLength));
			}
			o += length;
		}
		// the extensions ended before the end of the captured bytes without a server_name: there is none;
		// if the captured bytes ended first, the rest was cut off
		return extEnd <= b.length ? null : "truncated";
	} catch {
		return null;
	}
}

function hostname(raw: string): string | null {
	const name = raw.toLowerCase().replace(/\.$/, "");
	return name.length > 0 && name.length <= MAX_HOSTNAME && HOSTNAME.test(name)
		? name
		: null;
}
