// Verifies minisign 2 (SLH-DSA-SHA2-128s) signatures of neod releases (spec 3.7 "Verifier").
//
// This file is run by the root helper, by the server and, under Node's type stripping, by scripts/verify-release.mts in CI: it
// imports only node:crypto and node:fs/promises, has no relative import and uses erasable TypeScript only (no enum, no
// parameter property). The format is that of minisign 2.0.1 (.superpowers/sdd/oss/minisign2-format.md):
//   public key file  line 1: "untrusted comment: ...", line 2: base64("SL" || key id[8] || pk[32])       (42 bytes)
//   signature file   line 1: "untrusted comment: ...", line 2: base64("SL" || key id[8] || sig[7856])    (7866 bytes)
//                    line 3: "trusted comment: " || text
//   signed message   SHA-256(file) || text, pure SLH-DSA with the context "minisign"; no global signature.
// Errors are fixed sentences with a reason code; they never contain text from the files.
import {
	createHash,
	createPublicKey,
	type KeyObject,
	verify,
} from "node:crypto";
import { constants, lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";

/** The bounds of the files. The same numbers as NEO_RELEASE in the shared contract; a test keeps them equal. */
export const SIGNATURE_LIMITS = {
	keyBytes: 1024,
	signatureBytes: 16_384,
	untrustedCommentBytes: 1024,
	commentBytes: 192,
} as const;

export type SignatureReason =
	"malformed" | "unknown-key" | "invalid" | "comment" | "scope";

export const SIGNATURE_ERROR_MESSAGES: Record<SignatureReason, string> = {
	malformed: "The key or signature file is not in the expected form.",
	"unknown-key": "The signature was made with a key this host does not trust.",
	invalid: "The signature does not match the file.",
	comment: "The signed comment is not the one expected for this release.",
	scope: "This key may not sign this kind of release.",
};

export class SignatureError extends Error {
	reason: SignatureReason;
	constructor(reason: SignatureReason) {
		super(SIGNATURE_ERROR_MESSAGES[reason]);
		this.name = "SignatureError";
		this.reason = reason;
	}
}

export type KeyScope = "any" | "nightly";

export interface ReleaseKey {
	/** 16 upper-case hex characters: the 8 key id bytes in reverse order, as minisign shows them. */
	id: string;
	/** The file name without `.pub`; for messages the caller builds, never from the key. */
	name: string;
	/** From the folder the key was loaded from, never read from the key or a signature. */
	scope: KeyScope;
	key: KeyObject;
}

export interface ReleaseSignature {
	keyId: string;
	signature: Buffer;
	trustedComment: string;
}

const ALG = "SL";
const ALG_BYTES = 2;
const KEYID_BYTES = 8;
const PK_BYTES = 32;
const SIG_BYTES = 7856;
const CONTEXT = Buffer.from("minisign");
const UNTRUSTED_PREFIX = "untrusted comment: ";
const TRUSTED_PREFIX = "trusted comment: ";
// DER SubjectPublicKeyInfo header of an SLH-DSA-SHA2-128s key (OID 2.16.840.1.101.3.4.3.20), then the 32 key bytes.
const SPKI_PREFIX = Buffer.from("3030300b0609608648016503040314032100", "hex");

function fail(reason: SignatureReason): never {
	throw new SignatureError(reason);
}

function toBuffer(input: string | Uint8Array): Buffer {
	return typeof input === "string"
		? Buffer.from(input, "utf8")
		: Buffer.from(input);
}

/** Strict standard base64 with padding: decoding and encoding again must give the same text. */
function decodeBase64(line: Buffer): Buffer {
	const text = line.toString("latin1");
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length % 4 !== 0)
		fail("malformed");
	const bytes = Buffer.from(text, "base64");
	if (bytes.toString("base64") !== text) fail("malformed");
	return bytes;
}

/** The lines of a file as bytes: a line ends at LF, one CR before it is dropped, any other CR is refused. */
function splitLines(buf: Buffer): Buffer[] {
	const out: Buffer[] = [];
	let start = 0;
	while (start < buf.length) {
		let end = buf.indexOf(0x0a, start);
		const next = end === -1 ? buf.length : end + 1;
		if (end === -1) end = buf.length;
		let line = buf.subarray(start, end);
		if (line.length > 0 && line[line.length - 1] === 0x0d)
			line = line.subarray(0, line.length - 1);
		if (line.includes(0x0d)) fail("malformed");
		out.push(line);
		start = next;
	}
	return out;
}

function startsWith(line: Buffer, prefix: string): boolean {
	return line.subarray(0, prefix.length).toString("latin1") === prefix;
}

function keyIdOf(raw: Buffer): string {
	return Buffer.from(raw.subarray(ALG_BYTES, ALG_BYTES + KEYID_BYTES))
		.reverse()
		.toString("hex")
		.toUpperCase();
}

/**
 * A public key file. The scope is given by the caller (from the folder the file was in), not read from the key.
 * `Ed` / `ED` (Ed25519) keys are refused.
 */
export function parsePublicKey(
	text: string | Uint8Array,
	name: string,
	scope: KeyScope,
): ReleaseKey {
	const buf = toBuffer(text);
	if (buf.length > SIGNATURE_LIMITS.keyBytes) fail("malformed");
	const lines = splitLines(buf);
	if (lines.length !== 2) fail("malformed");
	const [comment, body] = lines as [Buffer, Buffer];
	if (!startsWith(comment, UNTRUSTED_PREFIX)) fail("malformed");
	const raw = decodeBase64(body);
	if (raw.length !== ALG_BYTES + KEYID_BYTES + PK_BYTES) fail("malformed");
	if (raw.subarray(0, ALG_BYTES).toString("latin1") !== ALG) fail("malformed");
	let key: KeyObject;
	try {
		key = createPublicKey({
			key: Buffer.concat([SPKI_PREFIX, raw.subarray(ALG_BYTES + KEYID_BYTES)]),
			format: "der",
			type: "spki",
		});
	} catch {
		return fail("malformed");
	}
	if (key.asymmetricKeyType !== "slh-dsa-sha2-128s") fail("malformed");
	return { id: keyIdOf(raw), name, scope, key };
}

/**
 * A signature file: exactly three lines. The trusted comment must be printable ASCII (0x20 to 0x7e) of at most 192 bytes;
 * anything else, a tab included, is refused with the reason `comment`.
 */
export function parseSignature(text: string | Uint8Array): ReleaseSignature {
	const buf = toBuffer(text);
	if (buf.length > SIGNATURE_LIMITS.signatureBytes) fail("malformed");
	const lines = splitLines(buf);
	if (lines.length !== 3) fail("malformed");
	const [comment, body, trusted] = lines as [Buffer, Buffer, Buffer];
	if (!startsWith(comment, UNTRUSTED_PREFIX)) fail("malformed");
	if (comment.length > SIGNATURE_LIMITS.untrustedCommentBytes)
		fail("malformed");
	const raw = decodeBase64(body);
	if (raw.length !== ALG_BYTES + KEYID_BYTES + SIG_BYTES) fail("malformed");
	if (raw.subarray(0, ALG_BYTES).toString("latin1") !== ALG) fail("malformed");
	if (!startsWith(trusted, TRUSTED_PREFIX)) fail("malformed");
	const commentBytes = trusted.subarray(TRUSTED_PREFIX.length);
	if (commentBytes.length > SIGNATURE_LIMITS.commentBytes) fail("comment");
	for (const byte of commentBytes) {
		if (byte < 0x20 || byte > 0x7e) fail("comment");
	}
	return {
		keyId: keyIdOf(raw),
		signature: Buffer.from(raw.subarray(ALG_BYTES + KEYID_BYTES)),
		trustedComment: commentBytes.toString("latin1"),
	};
}

/**
 * Checks `signatureText` over `message` (the manifest bytes) against the keys. The key is found by the id in the signature
 * (not found: `unknown-key`, which is not the same as `invalid`). Returns the key and the trusted comment; the caller must
 * still compare the comment with the manifest (`checkComment`) and the key's scope (`checkScope`) before it uses the manifest.
 */
export function verifySigned(
	message: Uint8Array,
	signatureText: string | Uint8Array,
	keys: readonly ReleaseKey[],
): { key: ReleaseKey; trustedComment: string } {
	const sig = parseSignature(signatureText);
	const key = keys.find((k) => k.id === sig.keyId);
	if (!key) return fail("unknown-key");
	const signed = Buffer.concat([
		createHash("sha256").update(message).digest(),
		Buffer.from(sig.trustedComment, "latin1"),
	]);
	let ok = false;
	try {
		// Without the context a valid signature does not verify.
		ok = verify(
			null,
			signed,
			{ key: key.key, context: CONTEXT },
			sig.signature,
		);
	} catch {
		ok = false;
	}
	if (!ok) fail("invalid");
	return { key, trustedComment: sig.trustedComment };
}

/** The trusted comment must be exactly the text built from the manifest's own fields, byte for byte. */
export function checkComment(actual: string, expected: string): void {
	if (actual !== expected) fail("comment");
}

/** A key from the nightly folder may sign nothing but `channel=nightly`. */
export function checkScope(key: ReleaseKey, channel: string): void {
	if (key.scope === "nightly" && channel !== "nightly") fail("scope");
}

export interface KeySource {
	dir: string;
	scope: KeyScope;
}

/**
 * Loads the `*.pub` files directly in each folder (no recursion); a missing folder is empty. With `rules` (the helper) a folder
 * and every file must be a plain directory / regular file (no symlink), owned by `rootUid` and writable by nobody else, or it
 * is skipped; files over 1 KiB and files that are not keys are skipped. The same key id twice, in one or two folders, is refused.
 */
export async function loadReleaseKeys(
	sources: readonly KeySource[],
	rules: { rootUid: number } | null,
): Promise<ReleaseKey[]> {
	const keys: ReleaseKey[] = [];
	const seen = new Set<string>();
	for (const source of sources) {
		let names: string[];
		try {
			const dir = await lstat(source.dir);
			if (!dir.isDirectory()) continue;
			if (rules && (dir.uid !== rules.rootUid || (dir.mode & 0o022) !== 0))
				continue;
			names = (await readdir(source.dir))
				.filter((n) => n.endsWith(".pub") && n.length > 4)
				.sort();
		} catch {
			continue;
		}
		for (const fileName of names) {
			const text = await readKeyFile(join(source.dir, fileName), rules);
			if (text === null) continue;
			let key: ReleaseKey;
			try {
				key = parsePublicKey(text, fileName.slice(0, -4), source.scope);
			} catch {
				continue;
			}
			if (seen.has(key.id)) fail("malformed");
			seen.add(key.id);
			keys.push(key);
		}
	}
	return keys;
}

async function readKeyFile(
	path: string,
	rules: { rootUid: number } | null,
): Promise<Buffer | null> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		// O_NOFOLLOW: a symlink is refused at open, there is no gap between a check and the read.
		handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
		const st = await handle.stat();
		if (!st.isFile()) return null;
		if (rules && (st.uid !== rules.rootUid || (st.mode & 0o022) !== 0))
			return null;
		if (st.size > SIGNATURE_LIMITS.keyBytes) return null;
		return await handle.readFile();
	} catch {
		return null;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}
