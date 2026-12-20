// A fake push service for tests (no real push, nothing leaves the machine): it takes the POSTs neo makes to a subscription's
// endpoint, keeps them, answers with a scripted status, and can decrypt a message as the browser would (RFC 8291 aes128gcm).
// Only erasable TypeScript syntax and node: imports, so Node 26 and Playwright run it as it is.
import {
	createDecipheriv,
	createECDH,
	type ECDH,
	hkdfSync,
	randomBytes,
} from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface PushRequest {
	path: string;
	headers: Record<string, string | string[] | undefined>;
	body: Buffer;
}

export interface FakePush {
	/** `http://127.0.0.1:<port>`: the origin the mock host lets through its allowlist (`NEO_MOCK_PUSH_ORIGIN`). */
	origin: string;
	requests: PushRequest[];
	/** The status the next requests get (201 by default). */
	status: number;
	/** A subscription of a "browser" that this fake can decrypt for. */
	subscription(path?: string): BrowserKeys;
	close(): Promise<void>;
}

export interface BrowserKeys {
	endpoint: string;
	/** The browser's public key and auth secret, base64url, as `PushSubscription.toJSON()` gives them. */
	p256dh: string;
	auth: string;
	/** Decrypts a request body made for these keys and returns the JSON the message carried. */
	decrypt(body: Buffer): {
		title: string;
		body: string;
		href: string;
		tag: string;
	};
}

export async function startFakePush(): Promise<FakePush> {
	const requests: PushRequest[] = [];
	const state = { status: 201 };
	const server: Server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			requests.push({
				path: req.url ?? "",
				headers: req.headers,
				body: Buffer.concat(chunks),
			});
			res.statusCode = state.status;
			res.end();
		});
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	const { port } = server.address() as AddressInfo;
	const origin = `http://127.0.0.1:${port}`;
	return {
		origin,
		requests,
		get status() {
			return state.status;
		},
		set status(value: number) {
			state.status = value;
		},
		subscription(path = `/push/${randomBytes(6).toString("hex")}`) {
			const ua = createECDH("prime256v1");
			ua.generateKeys();
			const auth = randomBytes(16);
			return {
				endpoint: `${origin}${path}`,
				p256dh: ua.getPublicKey().toString("base64url"),
				auth: auth.toString("base64url"),
				decrypt: (body) => decryptPush(body, ua, auth),
			};
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

/** What a browser does with a push body: derive the key from our public key in the header, then open the one record. */
export function decryptPush(
	body: Buffer,
	ua: ECDH,
	auth: Buffer,
): { title: string; body: string; href: string; tag: string } {
	const salt = body.subarray(0, 16);
	const idLen = body.readUInt8(20);
	const asPublic = body.subarray(21, 21 + idLen);
	const record = body.subarray(21 + idLen);
	const secret = ua.computeSecret(asPublic);
	const ikm = Buffer.from(
		hkdfSync(
			"sha256",
			secret,
			auth,
			Buffer.concat([
				Buffer.from("WebPush: info\0"),
				ua.getPublicKey(),
				asPublic,
			]),
			32,
		),
	);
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
	const d = createDecipheriv("aes-128-gcm", cek, nonce);
	d.setAuthTag(record.subarray(record.length - 16));
	const plain = Buffer.concat([
		d.update(record.subarray(0, record.length - 16)),
		d.final(),
	]);
	return JSON.parse(plain.subarray(0, -1).toString("utf8"));
}
