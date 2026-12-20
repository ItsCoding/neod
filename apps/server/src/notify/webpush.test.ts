import { createDecipheriv, createECDH, hkdfSync } from "node:crypto";
import { decodeJwt, importJWK, jwtVerify } from "jose";
import { describe, expect, test } from "vitest";
import { checkPushEndpoint } from "./push-hosts.js";
import {
	createPushSender,
	DEFAULT_VAPID_SUBJECT,
	encryptPayload,
	fromB64u,
	generateVapidKeys,
	MAX_PAYLOAD_BYTES,
	type PushPost,
	publicKeyOf,
	vapidAuthorization,
} from "./webpush.js";

// RFC 8291 appendix A and section 5: the example message, byte for byte.
const RFC = {
	plaintext: "When I grow up, I want to be a watermelon",
	asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
	uaPublic:
		"BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
	uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
	salt: "DGv6ra1nlYgDCS1FRnbzlw",
	auth: "BTBZMqHH6r4Tts7J_aSIgg",
	header:
		"DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
	ciphertext:
		"8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ",
};

describe("encryptPayload (RFC 8291)", () => {
	test("reproduces the RFC's example message exactly", () => {
		const ephemeral = createECDH("prime256v1");
		ephemeral.setPrivateKey(fromB64u(RFC.asPrivate));
		const body = encryptPayload({
			payload: Buffer.from(RFC.plaintext),
			p256dh: fromB64u(RFC.uaPublic),
			auth: fromB64u(RFC.auth),
			salt: fromB64u(RFC.salt),
			ephemeral,
		});
		// the two parts are base64 of separate byte strings (86 bytes is not a multiple of 3), so compare them as bytes
		expect(body.subarray(0, 86).toString("base64url")).toBe(RFC.header);
		expect(body.subarray(86).toString("base64url")).toBe(RFC.ciphertext);
		// and the whole message as in section 5 of the RFC
		expect(body.toString("base64url")).toBe(
			"DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
		);
		expect(body.length).toBe(86 + 41 + 1 + 16);
	});

	test("the browser's side decrypts a message made with random keys", () => {
		const ua = createECDH("prime256v1");
		ua.generateKeys();
		const auth = Buffer.from("0123456789abcdef");
		const body = encryptPayload({
			payload: Buffer.from('{"title":"Hej"}'),
			p256dh: ua.getPublicKey(),
			auth,
		});
		const salt = body.subarray(0, 16);
		expect(body.readUInt32BE(16)).toBe(4096);
		const idLen = body.readUInt8(20);
		expect(idLen).toBe(65);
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
			hkdfSync(
				"sha256",
				ikm,
				salt,
				Buffer.from("Content-Encoding: nonce\0"),
				12,
			),
		);
		const d = createDecipheriv("aes-128-gcm", cek, nonce);
		d.setAuthTag(record.subarray(record.length - 16));
		const plain = Buffer.concat([
			d.update(record.subarray(0, record.length - 16)),
			d.final(),
		]);
		expect(plain.at(-1)).toBe(0x02);
		expect(plain.subarray(0, -1).toString()).toBe('{"title":"Hej"}');
	});

	test("refuses a payload that does not fit, and keys of the wrong shape", () => {
		const ua = createECDH("prime256v1");
		ua.generateKeys();
		const ok = { p256dh: ua.getPublicKey(), auth: Buffer.alloc(16) };
		expect(() =>
			encryptPayload({ ...ok, payload: Buffer.alloc(MAX_PAYLOAD_BYTES + 1) }),
		).toThrow();
		expect(
			encryptPayload({ ...ok, payload: Buffer.alloc(MAX_PAYLOAD_BYTES) })
				.length,
		).toBe(4096);
		expect(() =>
			encryptPayload({
				...ok,
				payload: Buffer.from("x"),
				auth: Buffer.alloc(8),
			}),
		).toThrow();
		expect(() =>
			encryptPayload({
				...ok,
				payload: Buffer.from("x"),
				p256dh: Buffer.alloc(65),
			}),
		).toThrow();
	});
});

describe("VAPID", () => {
	test("the header carries an ES256 JWT for the push service's origin that the public key verifies", async () => {
		const keys = await generateVapidKeys();
		expect(fromB64u(keys.publicKey)).toHaveLength(65);
		expect(keys.publicKey).toBe(publicKeyOf(keys.privateJwk));
		const header = await vapidAuthorization(
			keys,
			new URL("https://fcm.googleapis.com/fcm/send/abc"),
			"mailto:owner@example.org",
			Date.UTC(2026, 11, 15),
		);
		const m = /^vapid t=([^,]+), k=(\S+)$/.exec(header);
		expect(m).not.toBeNull();
		expect(m?.[2]).toBe(keys.publicKey);
		const { d: _private, ...publicJwk } = keys.privateJwk;
		const verified = await jwtVerify(
			m?.[1] ?? "",
			await importJWK(publicJwk, "ES256"),
			{ currentDate: new Date(Date.UTC(2026, 11, 15)) },
		);
		expect(verified.protectedHeader.alg).toBe("ES256");
		expect(verified.payload.aud).toBe("https://fcm.googleapis.com");
		expect(verified.payload.sub).toBe("mailto:owner@example.org");
		expect(verified.payload.exp).toBe(
			Math.floor(Date.UTC(2026, 11, 15) / 1000) + 12 * 3600,
		);
		expect(header).not.toContain(keys.privateJwk.d ?? "never");
	});
});

describe("VAPID subject", () => {
	test("the JWT sub is the https origin or the mailto address when given, DEFAULT_VAPID_SUBJECT for anything Apple would refuse", async () => {
		const keys = await generateVapidKeys();
		const endpoint = new URL("https://web.push.apple.com/abc");
		const subOf = async (subject: string) => {
			const header = await vapidAuthorization(
				keys,
				endpoint,
				subject,
				Date.UTC(2026, 11, 15),
			);
			return decodeJwt(/^vapid t=([^,]+)/.exec(header)?.[1] ?? "").sub;
		};
		expect(await subOf("https://neo.example.org")).toBe(
			"https://neo.example.org",
		);
		expect(await subOf("mailto:owner@example.org")).toBe(
			"mailto:owner@example.org",
		);
		for (const bad of [
			"mailto:neo@localhost",
			"mailto: <a@b.c>",
			"https://localhost:8080",
			"https://10.0.0.5",
			"https://[::1]",
			"http://x",
			"",
		]) {
			expect(await subOf(bad)).toBe(DEFAULT_VAPID_SUBJECT);
		}
	});
});

describe("checkPushEndpoint", () => {
	test.each([
		"https://fcm.googleapis.com/fcm/send/abc",
		"https://updates.push.services.mozilla.com/wpush/v2/abc",
		"https://web.push.apple.com/abc",
		"https://api.push.apple.com/3/device/abc",
		"https://db5p.notify.windows.com/?token=abc",
	])("accepts %s", (u) => expect(checkPushEndpoint(u).ok).toBe(true));

	test.each([
		"http://fcm.googleapis.com/fcm/send/abc",
		"https://127.0.0.1/x",
		"https://[::1]/x",
		"https://10.0.0.5/x",
		"https://169.254.169.254/latest/meta-data",
		"https://2130706433/x",
		"https://0x7f.1/x",
		"https://localhost/x",
		"https://evil.example/x",
		"https://fcm.googleapis.com.evil.example/x",
		"https://evilfcm.googleapis.com/x",
		"https://notify.windows.com/x",
		"https://xnotify.windows.com/x",
		"https://fcm.googleapis.com@evil.example/x",
		"https://user:pw@fcm.googleapis.com/x",
		"https://fcm.googleapis.com:8443/x",
		"https://fcm.googleapis.com./x",
		"ftp://fcm.googleapis.com/x",
		"file:///etc/passwd",
		"not a url",
		"javascript:alert(1)",
	])("refuses %s", (u) => expect(checkPushEndpoint(u).ok).toBe(false));

	test("only the mock host's extra origin is let through besides", () => {
		const allow = { extraOrigin: "http://127.0.0.1:5555" };
		expect(checkPushEndpoint("http://127.0.0.1:5555/push/1", allow).ok).toBe(
			true,
		);
		expect(checkPushEndpoint("http://127.0.0.1:5556/push/1", allow).ok).toBe(
			false,
		);
		expect(checkPushEndpoint("http://127.0.0.1:5555/push/1").ok).toBe(false);
	});
});

describe("createPushSender", () => {
	const ua = createECDH("prime256v1");
	ua.generateKeys();
	const target = (endpoint: string) => ({
		endpoint,
		p256dh: ua.getPublicKey().toString("base64url"),
		auth: Buffer.alloc(16, 7).toString("base64url"),
	});
	const make = async (post: PushPost) => {
		const keys = await generateVapidKeys();
		return {
			keys,
			sender: createPushSender({
				keys: async () => keys,
				post,
				clock: () => 1_800_000_000_000,
			}),
		};
	};

	test("posts the encrypted body with the VAPID and encoding headers", async () => {
		const seen: {
			url: string;
			headers: Record<string, string>;
			body: Buffer;
		}[] = [];
		const { sender } = await make(async (url, headers, body) => {
			seen.push({ url: url.href, headers, body });
			return { status: 201 };
		});
		const r = await sender.send(
			target("https://fcm.googleapis.com/fcm/send/abc"),
			{ title: "t" },
			"mailto:o@example.org",
		);
		expect(r).toEqual({ kind: "sent" });
		expect(seen).toHaveLength(1);
		expect(seen[0]?.headers["Content-Encoding"]).toBe("aes128gcm");
		expect(seen[0]?.headers.Authorization).toMatch(/^vapid t=.+, k=.+$/);
		expect(seen[0]?.headers.TTL).toBe("86400");
		expect(seen[0]?.body.length).toBeGreaterThan(86);
	});

	test("404 and 410 mean the subscription is gone; other codes and network errors are failures", async () => {
		for (const [status, kind] of [
			[404, "gone"],
			[410, "gone"],
			[500, "failed"],
			[403, "failed"],
		] as const) {
			const { sender } = await make(async () => ({ status }));
			const r = await sender.send(
				target("https://fcm.googleapis.com/x"),
				{},
				"mailto:o@example.org",
			);
			expect(r.kind).toBe(kind);
		}
		const { sender } = await make(async () => {
			throw new Error("ECONNREFUSED secret-detail");
		});
		const r = await sender.send(
			target("https://fcm.googleapis.com/x"),
			{},
			"mailto:o@example.org",
		);
		expect(r).toEqual({
			kind: "failed",
			message: "The push service could not be reached.",
		});
	});

	test("a 403 from Apple says it refused neod's signature; other services keep the plain wording", async () => {
		const { sender: apple } = await make(async () => ({ status: 403 }));
		expect(
			await apple.send(
				target("https://web.push.apple.com/abc"),
				{},
				"mailto:o@example.org",
			),
		).toEqual({
			kind: "failed",
			message: "The push service answered 403 (it refused neod's signature).",
		});
		const { sender: fcm } = await make(async () => ({ status: 403 }));
		expect(
			await fcm.send(
				target("https://fcm.googleapis.com/x"),
				{},
				"mailto:o@example.org",
			),
		).toEqual({ kind: "failed", message: "The push service answered 403." });
	});

	test("an endpoint that is not on the allowlist is never contacted", async () => {
		let calls = 0;
		const { sender } = await make(async () => {
			calls += 1;
			return { status: 201 };
		});
		for (const e of [
			"http://fcm.googleapis.com/x",
			"https://127.0.0.1/x",
			"https://evil.example/x",
		]) {
			const r = await sender.send(target(e), {}, "mailto:o@example.org");
			expect(r.kind).toBe("failed");
		}
		expect(calls).toBe(0);
	});

	test("keys that are not a real P-256 point are a failure, not a crash", async () => {
		const { sender } = await make(async () => ({ status: 201 }));
		const r = await sender.send(
			{
				endpoint: "https://fcm.googleapis.com/x",
				p256dh: "AAAA",
				auth: "AAAA",
			},
			{},
			"mailto:o@example.org",
		);
		expect(r.kind).toBe("failed");
	});
});
