import { createHmac } from "node:crypto";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 base32 as authenticator apps read it: spaces, padding and case do not matter. */
export function base32Decode(text: string): Buffer {
	const bits = [...text.replace(/[\s=]/g, "").toUpperCase()]
		.map((char) => {
			const value = BASE32.indexOf(char);
			if (value < 0) throw new Error(`not a base32 character: ${char}`);
			return value.toString(2).padStart(5, "0");
		})
		.join("");
	const bytes: number[] = [];
	for (let i = 0; i + 8 <= bits.length; i += 8) {
		bytes.push(Number.parseInt(bits.slice(i, i + 8), 2));
	}
	return Buffer.from(bytes);
}

/** The 6-digit RFC 6238 code (HMAC-SHA1, 30 s time step, RFC 4226 truncation) for `atMs`. */
export function totpCode(secret: string, atMs: number = Date.now()): string {
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(Math.floor(atMs / 30_000)));
	const hmac = createHmac("sha1", base32Decode(secret))
		.update(counter)
		.digest();
	const offset = hmac.readUInt8(hmac.length - 1) & 0x0f;
	const binary = hmac.readUInt32BE(offset) & 0x7fffffff;
	return String(binary % 1_000_000).padStart(6, "0");
}
