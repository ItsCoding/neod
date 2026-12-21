import {
	createHash,
	sign as cryptoSign,
	generateKeyPairSync,
	randomBytes,
} from "node:crypto";

// A throwaway signing key for the mock host's update feed (NEO_HOST=mock): made in memory when the server starts, never written to
// disk, trusted by nothing but the mock's own update path. The layout is the one `signature.ts` reads (minisign 2, SLH-DSA-SHA2-128s,
// context "minisign", message = SHA-256(file) followed by the trusted comment). Only the mock wiring loads this file.

export interface MockSigner {
	/** The public key file, as minisign writes it. */
	pubText: string;
	/** 16 upper-case hex characters, as minisign shows it. */
	keyId: string;
	/** The text of `<file>.minisig2` for `file`, with this trusted comment. */
	sign(file: Uint8Array, trustedComment: string): string;
}

const SPKI_PREFIX_BYTES = 18;
const CONTEXT = Buffer.from("minisign");

export function createMockSigner(): MockSigner {
	const { publicKey, privateKey } = generateKeyPairSync("slh-dsa-sha2-128s");
	const pk = publicKey
		.export({ format: "der", type: "spki" })
		.subarray(SPKI_PREFIX_BYTES);
	const id = randomBytes(8);
	const keyId = Buffer.from(id).reverse().toString("hex").toUpperCase();
	const pubText = `untrusted comment: minisign2 public key ${keyId}\n${Buffer.concat([Buffer.from("SL"), id, pk]).toString("base64")}\n`;
	return {
		pubText,
		keyId,
		sign(file, trustedComment) {
			const message = Buffer.concat([
				createHash("sha256").update(file).digest(),
				Buffer.from(trustedComment),
			]);
			const signature = cryptoSign(null, message, {
				key: privateKey,
				context: CONTEXT,
			});
			const body = Buffer.concat([Buffer.from("SL"), id, signature]).toString(
				"base64",
			);
			return `untrusted comment: signature from minisign secret key\n${body}\ntrusted comment: ${trustedComment}\n`;
		},
	};
}
