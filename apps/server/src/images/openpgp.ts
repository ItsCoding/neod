import { constants, verify } from "node:crypto";
import type { MakerKey } from "./maker-keys.js";

// Checks a detached OpenPGP signature with one key that is fixed in the code (RFC 9580 / 4880, version 4, RSA with SHA-2: what the makers of
// the ready systems use). The proof is `node:crypto`'s; what is here only takes the signature apart and puts together the bytes it is
// over. So every neod host can check it, without a program that may be missing and without a key ring. Anything else than what is expected
// is "not signed by this key", never something to look past.

const HASHES: Record<number, string> = {
	8: "sha256",
	9: "sha384",
	10: "sha512",
};
const RSA = 1;
/** A signature over a file as it is. */
const BINARY = 0;
/** The parts of a signature that may be marked as critical and are understood here: made at, ends at, the key that made it (twice). */
const KNOWN = new Set([2, 3, 16, 33]);
const MAX_SIGNATURE = 16 * 1024;

/** The bytes of a signature file, also of one in "ASCII armor"; null when it is neither. */
function unarmored(file: Buffer): Buffer | null {
	const text = file.toString("latin1");
	if (!text.startsWith("-----BEGIN")) return file;
	const body =
		/^-----BEGIN PGP SIGNATURE-----\r?\n(?:[!-9;-~]+: [^\r\n]*\r?\n)*\r?\n([A-Za-z0-9+/=\r\n]+?)(?:\r?\n=[A-Za-z0-9+/]{4})?\r?\n-----END PGP SIGNATURE-----\s*$/.exec(
			text,
		)?.[1];
	return body ? Buffer.from(body.replace(/\s/g, ""), "base64") : null;
}

/** The body of the one packet in `bytes`, when that is a signature. */
function signaturePacket(bytes: Buffer): Buffer | null {
	const tag = bytes[0] ?? 0;
	if ((tag & 0x80) === 0) return null;
	const first = bytes[1] ?? 0;
	let kind: number;
	let start: number;
	let length: number;
	if ((tag & 0x40) !== 0) {
		kind = tag & 0x3f;
		if (first < 192) [start, length] = [2, first];
		else if (first < 224)
			[start, length] = [3, ((first - 192) << 8) + bytes.readUInt8(2) + 192];
		else if (first === 255) [start, length] = [6, bytes.readUInt32BE(2)];
		else return null;
	} else {
		kind = (tag >> 2) & 0xf;
		const size = tag & 3;
		if (size === 3) return null;
		const width = 1 << size;
		[start, length] = [1 + width, bytes.readUIntBE(1, width)];
	}
	// one signature and nothing after it
	return kind === 2 && start + length === bytes.length
		? bytes.subarray(start)
		: null;
}

/** The parts of the hashed area by their type; null when one is cut short, or is critical and not understood. */
function parts(area: Buffer): Map<number, Buffer> | null {
	const found = new Map<number, Buffer>();
	let at = 0;
	while (at < area.length) {
		let length = area.readUInt8(at);
		at += 1;
		if (length === 255) {
			length = area.readUInt32BE(at);
			at += 4;
		} else if (length >= 192) {
			length = ((length - 192) << 8) + area.readUInt8(at) + 192;
			at += 1;
		}
		if (length < 1 || at + length > area.length) return null;
		const type = area.readUInt8(at);
		if ((type & 0x80) !== 0 && !KNOWN.has(type & 0x7f)) return null;
		found.set(type & 0x7f, area.subarray(at + 1, at + length));
		at += length;
	}
	return found;
}

function check(
	data: Buffer,
	file: Buffer,
	key: MakerKey,
	now: number,
): number | null {
	const bytes = unarmored(file);
	const packet = bytes && signaturePacket(bytes);
	if (!packet || packet.length < 12) return null;
	const hash = HASHES[packet.readUInt8(3)];
	if (packet[0] !== 4 || packet[1] !== BINARY || packet[2] !== RSA || !hash)
		return null;
	const hashedEnd = 6 + packet.readUInt16BE(4);
	const hashed = parts(packet.subarray(6, hashedEnd));
	if (!hashed) return null;
	const made = hashed.get(2);
	if (made?.length !== 4) return null;
	const madeAt = made.readUInt32BE(0);
	const lasts = hashed.get(3)?.readUInt32BE(0) ?? 0;
	if (lasts !== 0 && (madeAt + lasts) * 1000 < now) return null;
	const issuer = hashed.get(33);
	if (issuer && issuer.toString("hex", 1).toUpperCase() !== key.fingerprint)
		return null;

	const numberAt = hashedEnd + 2 + packet.readUInt16BE(hashedEnd) + 2;
	const length = Math.ceil(packet.readUInt16BE(numberAt) / 8);
	const number = packet.subarray(numberAt + 2);
	if (number.length !== length || length > 512) return null;
	const trailer = Buffer.alloc(6);
	trailer.writeUInt8(4, 0);
	trailer.writeUInt8(0xff, 1);
	trailer.writeUInt32BE(hashedEnd, 2);
	const good = verify(
		hash,
		Buffer.concat([data, packet.subarray(0, hashedEnd), trailer]),
		{ key: key.pem, padding: constants.RSA_PKCS1_PADDING },
		// all keys here have 4096 bits; a signature that begins with zeros is written shorter
		Buffer.concat([Buffer.alloc(512 - length), number]),
	);
	return good ? madeAt * 1000 : null;
}

/**
 * When `key` made `signature` over exactly `data`, or null when it did not. A signature says nothing about how current the data is: an old
 * file can be served again with its old signature, and the clock here can be behind, so whoever uses it looks at the time.
 */
export function signedAt(
	data: Buffer,
	signature: Buffer,
	key: MakerKey,
	now: number,
): number | null {
	if (signature.length > MAX_SIGNATURE) return null;
	try {
		return check(data, signature, key, now);
	} catch {
		// a length that points behind the end
		return null;
	}
}
