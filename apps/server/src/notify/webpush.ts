import {
	createCipheriv,
	createECDH,
	type ECDH,
	hkdfSync,
	randomBytes,
} from "node:crypto";
import { request } from "node:https";
import { isIP } from "node:net";
import { exportJWK, generateKeyPair, importJWK, type JWK, SignJWT } from "jose";
import { safeLookup } from "../iso/ssrf.js";
import { checkPushEndpoint, type PushAllow } from "./push-hosts.js";

// Web Push to neo's own app (spec 8 item 20): the payload is encrypted as RFC 8291 `aes128gcm` with `node:crypto`, the request is
// authorised by a VAPID JWT (RFC 8292, ES256, `jose`). No push library. The private VAPID key is only ever handed to `sign`; nothing
// here logs a key, an endpoint or a payload.

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");
export const fromB64u = (s: string) => Buffer.from(s, "base64url");

/** Biggest cleartext payload: the push services take 4096 bytes in all (86 header, 17 record overhead). */
export const MAX_PAYLOAD_BYTES = 3993;
const RECORD_SIZE = 4096;

export interface EncryptInput {
	payload: Buffer;
	/** The browser's P-256 public key, 65 bytes uncompressed. */
	p256dh: Buffer;
	/** The browser's 16-byte authentication secret. */
	auth: Buffer;
	/** Fixed values for the RFC's test vector; random ones otherwise. */
	salt?: Buffer;
	ephemeral?: ECDH;
}

/** The body of the push request: header (salt, record size, key id = our one-time public key) and one encrypted record. */
export function encryptPayload(input: EncryptInput): Buffer {
	if (input.payload.length > MAX_PAYLOAD_BYTES)
		throw new Error("the payload is too large");
	if (input.p256dh.length !== 65 || input.p256dh[0] !== 0x04)
		throw new Error("not a P-256 public key");
	if (input.auth.length !== 16) throw new Error("not a 16-byte auth secret");
	const salt = input.salt ?? randomBytes(16);
	let ephemeral = input.ephemeral;
	if (!ephemeral) {
		ephemeral = createECDH("prime256v1");
		ephemeral.generateKeys();
	}
	const asPublic = ephemeral.getPublicKey();
	const secret = ephemeral.computeSecret(input.p256dh);
	const keyInfo = Buffer.concat([
		Buffer.from("WebPush: info\0"),
		input.p256dh,
		asPublic,
	]);
	const ikm = Buffer.from(hkdfSync("sha256", secret, input.auth, keyInfo, 32));
	const cek = Buffer.from(
		hkdfSync(
			"sha256",
			ikm,
			salt,
			Buffer.from("Content-Encoding: aes128gcm\0"),
			16,
		),
	);
	const nonce = Buffer.from(
		hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12),
	);
	const cipher = createCipheriv("aes-128-gcm", cek, nonce);
	// one record, the last one: the payload, then the delimiter 0x02
	const encrypted = Buffer.concat([
		cipher.update(Buffer.concat([input.payload, Buffer.from([0x02])])),
		cipher.final(),
		cipher.getAuthTag(),
	]);
	const header = Buffer.alloc(21);
	salt.copy(header, 0);
	header.writeUInt32BE(RECORD_SIZE, 16);
	header.writeUInt8(asPublic.length, 20);
	return Buffer.concat([header, asPublic, encrypted]);
}

// ---- VAPID ----

export interface VapidKeys {
	/** The private key as a JWK (sealed by the caller, never returned by an API). */
	privateJwk: JWK;
	/** The uncompressed public point, base64url: the `applicationServerKey` of the browser and the `k=` of the header. */
	publicKey: string;
}

export function publicKeyOf(privateJwk: JWK): string {
	if (!privateJwk.x || !privateJwk.y) throw new Error("not an EC key");
	return b64u(
		Buffer.concat([
			Buffer.from([0x04]),
			fromB64u(privateJwk.x),
			fromB64u(privateJwk.y),
		]),
	);
}

export async function generateVapidKeys(): Promise<VapidKeys> {
	const pair = await generateKeyPair("ES256", { extractable: true });
	const privateJwk = await exportJWK(pair.privateKey);
	return { privateJwk, publicKey: publicKeyOf(privateJwk) };
}

/**
 * The VAPID `sub` when the panel has no https origin. Apple's push service refuses a localhost mailto subject with 403
 * (BadJwtToken), so the fallback is a public https URL.
 */
export const DEFAULT_VAPID_SUBJECT = "https://github.com/ItsCoding/neod";

/** True for a subject the push services accept: an https URL with a public name, or a mailto: address with a dotted domain. */
export function isUsableVapidSubject(subject: string): boolean {
	if (subject.startsWith("mailto:"))
		return /^mailto:[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(subject);
	if (!subject.startsWith("https://")) return false;
	let url: URL;
	try {
		url = new URL(subject);
	} catch {
		return false;
	}
	const host = url.hostname.replace(/^\[|\]$/g, "");
	return (
		url.protocol === "https:" &&
		host !== "localhost" &&
		!host.endsWith(".localhost") &&
		isIP(host) === 0
	);
}

/** The `Authorization` header value: `vapid t=<jwt>, k=<public key>`. `aud` is the origin of the push service. */
export async function vapidAuthorization(
	keys: VapidKeys,
	endpoint: URL,
	subject: string,
	nowMs: number,
): Promise<string> {
	const key = await importJWK(keys.privateJwk, "ES256");
	const jwt = await new SignJWT({})
		.setProtectedHeader({ alg: "ES256", typ: "JWT" })
		.setAudience(endpoint.origin)
		// a subject that is not a real https URL or mailto address is refused by Apple, so it is replaced
		.setSubject(isUsableVapidSubject(subject) ? subject : DEFAULT_VAPID_SUBJECT)
		// at most 24 hours; 12 keeps clock differences harmless
		.setExpirationTime(Math.floor(nowMs / 1000) + 12 * 3600)
		.sign(key);
	return `vapid t=${jwt}, k=${keys.publicKey}`;
}

// ---- sending ----

/** Apple's 403 means it refused the signature itself (a bad VAPID subject, for one), so the message says so. */
function refusedBy(status: number, url: URL): string {
	return status === 403 && url.hostname.endsWith(".push.apple.com")
		? " (it refused neod's signature)"
		: "";
}

export type PushOutcome =
	| { kind: "sent" }
	/** 404 or 410: the subscription is gone for good. */
	| { kind: "gone" }
	| { kind: "failed"; message: string };

export interface PushTarget {
	endpoint: string;
	p256dh: string;
	auth: string;
}

/** Posts one request. Injected in tests (and in the e2e mock, which allows its own fake push service). */
export type PushPost = (
	url: URL,
	headers: Record<string, string>,
	body: Buffer,
) => Promise<{ status: number }>;

const MAX_RESPONSE_BYTES = 4096;

/** The real one: https only, no redirects, a 10 s timeout, and a connection that refuses private and loopback addresses. */
export const postHttps: PushPost = (url, headers, body) =>
	new Promise((resolve, reject) => {
		const req = request(
			url,
			{
				method: "POST",
				headers: { ...headers, "Content-Length": String(body.length) },
				lookup: safeLookup(false) as never,
				timeout: 10_000,
			},
			(res) => {
				let seen = 0;
				res.on("data", (chunk: Buffer) => {
					seen += chunk.length;
					if (seen > MAX_RESPONSE_BYTES) res.destroy();
				});
				res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
				res.on("close", () => resolve({ status: res.statusCode ?? 0 }));
				res.on("error", () => resolve({ status: res.statusCode ?? 0 }));
			},
		);
		req.on("timeout", () => req.destroy(new Error("timeout")));
		req.on("error", reject);
		req.end(body);
	});

/** How long the push service keeps a message for a device that is away, and how soon it should wake it. */
export interface PushOptions {
	ttlSeconds: number;
	urgency: "normal" | "high";
}

export interface PushSender {
	send(
		target: PushTarget,
		payload: object,
		subject: string,
		options?: PushOptions,
	): Promise<PushOutcome>;
}

/** Encrypts and posts a message to one subscription, after the endpoint passed the allowlist. */
export function createPushSender(deps: {
	keys: () => Promise<VapidKeys | null>;
	allow?: PushAllow;
	post?: PushPost;
	clock?: () => number;
}): PushSender {
	const post = deps.post ?? postHttps;
	const clock = deps.clock ?? Date.now;
	return {
		async send(target, payload, subject, options) {
			const verdict = checkPushEndpoint(target.endpoint, deps.allow);
			if (!verdict.ok)
				return {
					kind: "failed",
					message: `Endpoint refused: ${verdict.reason}.`,
				};
			const keys = await deps.keys();
			if (!keys) return { kind: "failed", message: "Push is not set up." };
			let body: Buffer;
			try {
				body = encryptPayload({
					payload: Buffer.from(JSON.stringify(payload), "utf8"),
					p256dh: fromB64u(target.p256dh),
					auth: fromB64u(target.auth),
				});
			} catch {
				return { kind: "failed", message: "The device's keys are not valid." };
			}
			try {
				const res = await post(
					verdict.url,
					{
						Authorization: await vapidAuthorization(
							keys,
							verdict.url,
							subject,
							clock(),
						),
						"Content-Encoding": "aes128gcm",
						"Content-Type": "application/octet-stream",
						TTL: String(options?.ttlSeconds ?? 86_400),
						Urgency: options?.urgency ?? "normal",
					},
					body,
				);
				if (res.status >= 200 && res.status < 300) return { kind: "sent" };
				if (res.status === 404 || res.status === 410) return { kind: "gone" };
				return {
					kind: "failed",
					message: `The push service answered ${res.status}${refusedBy(res.status, verdict.url)}.`,
				};
			} catch {
				return {
					kind: "failed",
					message: "The push service could not be reached.",
				};
			}
		},
	};
}
