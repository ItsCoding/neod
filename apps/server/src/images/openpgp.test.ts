import {
	constants,
	createHash,
	createPublicKey,
	generateKeyPairSync,
	sign,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { ALMALINUX_9, type MakerKey, ROCKY_9, UBUNTU } from "./maker-keys.js";
import { signedAt } from "./openpgp.js";

const fixture = (name: string) =>
	readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url));
const NOW = Date.UTC(2026, 11, 29);

const signedBy = (...args: Parameters<typeof signedAt>): boolean =>
	signedAt(...args) !== null;

// The real files of the makers, as their servers gave them on 2026-12-29.
const REAL: [string, string, string, MakerKey][] = [
	["Ubuntu", "ubuntu-SHA256SUMS", "ubuntu-SHA256SUMS.gpg", UBUNTU],
	["AlmaLinux", "almalinux-CHECKSUM", "almalinux-CHECKSUM.asc", ALMALINUX_9],
	["Rocky Linux", "rocky-CHECKSUM", "rocky-CHECKSUM.asc", ROCKY_9],
];

describe("the makers' signatures", () => {
	test.each(REAL)("%s: the real one counts", (_maker, data, signature, key) => {
		expect(signedBy(fixture(data), fixture(signature), key, NOW)).toBe(true);
	});

	test.each(REAL)(
		"%s: a changed file, another maker's key, no signature do not",
		(_maker, data, signature, key) => {
			const good = fixture(data);
			const changed = Buffer.from(good);
			changed[10] = (changed[10] as number) ^ 1;
			const other = key === UBUNTU ? ROCKY_9 : UBUNTU;
			expect(signedBy(changed, fixture(signature), key, NOW)).toBe(false);
			expect(
				signedBy(
					Buffer.concat([good, Buffer.from("\n")]),
					fixture(signature),
					key,
					NOW,
				),
			).toBe(false);
			expect(signedBy(good, fixture(signature), other, NOW)).toBe(false);
			// the same with the word of the signature about who made it left out of the question
			expect(
				signedBy(good, fixture(signature), { ...key, pem: other.pem }, NOW),
			).toBe(false);
			expect(signedBy(good, Buffer.alloc(0), key, NOW)).toBe(false);
			expect(signedBy(good, Buffer.from("<html>404</html>"), key, NOW)).toBe(
				false,
			);
		},
	);

	test("the day of the signature is said, also when the clock here is behind: whoever uses it compares", () => {
		const data = fixture("almalinux-CHECKSUM");
		const signature = fixture("almalinux-CHECKSUM.asc");
		const at = signedAt(data, signature, ALMALINUX_9, NOW) as number;
		expect(at).toBeGreaterThan(Date.UTC(2026, 0, 1));
		expect(at).toBeLessThan(NOW);
		const day = 24 * 3_600_000;
		expect(signedAt(data, signature, ALMALINUX_9, at - 2 * day)).toBe(at);
	});

	test("no changed byte of a signature is looked past, and none makes it throw", () => {
		const data = fixture("ubuntu-SHA256SUMS");
		// without its armor
		const text = fixture("ubuntu-SHA256SUMS.gpg").toString("latin1");
		const good = Buffer.from(
			text.split("\n\n")[1]?.split("\n=")[0] as string,
			"base64",
		);
		expect(signedBy(data, good, UBUNTU, NOW)).toBe(true);
		const unhashed = new Set<number>();
		// the area behind the signed part, and the two bytes that only help to find a wrong key early, are not signed
		const hashedEnd = 3 + 6 + good.readUInt16BE(3 + 4);
		const area = good.readUInt16BE(hashedEnd);
		for (let i = 2; i < 2 + area; i++) unhashed.add(hashedEnd + i);
		unhashed.add(hashedEnd + 2 + area).add(hashedEnd + 3 + area);
		for (let at = 0; at < good.length; at++) {
			if (unhashed.has(at)) continue;
			const bad = Buffer.from(good);
			bad[at] = (bad[at] as number) ^ 0x11;
			expect(signedBy(data, bad, UBUNTU, NOW), `byte ${at}`).toBe(false);
			expect(signedBy(data, good.subarray(0, at), UBUNTU, NOW)).toBe(false);
		}
	});

	test.each([UBUNTU, ALMALINUX_9, ROCKY_9])(
		"the key in the code is the one with the fingerprint the maker publishes: $fingerprint",
		(key) => {
			const jwk = createPublicKey(key.pem).export({ format: "jwk" });
			const number = (text: string) => {
				const bytes = Buffer.from(text, "base64url");
				const bits = bytes.length * 8 - Math.clz32(bytes[0] as number) + 24;
				const head = Buffer.alloc(2);
				head.writeUInt16BE(bits);
				return Buffer.concat([head, bytes]);
			};
			const head = Buffer.alloc(6);
			head.writeUInt8(4, 0);
			head.writeUInt32BE(key.createdAt, 1);
			head.writeUInt8(1, 5);
			const body = Buffer.concat([
				head,
				number(jwk.n as string),
				number(jwk.e as string),
			]);
			const length = Buffer.from([0x99, body.length >> 8, body.length & 0xff]);
			expect(createHash("sha1").update(length).update(body).digest("hex")).toBe(
				key.fingerprint.toLowerCase(),
			);
		},
	);
});

describe("a signature made here", () => {
	const { publicKey, privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 4096,
	});
	const key: MakerKey = {
		fingerprint: "A".repeat(40),
		createdAt: 0,
		pem: publicKey.export({ type: "spki", format: "pem" }) as string,
	};
	const data = Buffer.from("abc  file\n");
	const part = (type: number, value: Buffer) =>
		Buffer.concat([Buffer.from([value.length + 1, type]), value]);
	const u32 = (value: number) => {
		const out = Buffer.alloc(4);
		out.writeUInt32BE(value);
		return out;
	};
	const MADE = part(2, u32(NOW / 1000 - 100));
	function made(
		o: { type?: number; hash?: number; parts?: Buffer[]; after?: Buffer } = {},
	): Buffer {
		const area = Buffer.concat(o.parts ?? [MADE]);
		const hashed = Buffer.concat([
			Buffer.from([4, o.type ?? 0, 1, o.hash ?? 8, 0, area.length]),
			area,
		]);
		const names: Record<number, string> = { 2: "sha1", 8: "sha256" };
		const number = sign(
			names[o.hash ?? 8] as string,
			Buffer.concat([data, hashed, Buffer.from([4, 0xff]), u32(hashed.length)]),
			{ key: privateKey, padding: constants.RSA_PKCS1_PADDING },
		);
		const body = Buffer.concat([
			hashed,
			Buffer.from([0, 0, 0, 0, 16, 0]),
			number,
		]);
		return Buffer.concat([
			Buffer.from([0x89, body.length >> 8, body.length & 0xff]),
			body,
			o.after ?? Buffer.alloc(0),
		]);
	}

	test("counts", () => {
		expect(signedBy(data, made(), key, NOW)).toBe(true);
	});
	test.each([
		["SHA-1", { hash: 2 }],
		["another kind of signature", { type: 1 }],
		["no time", { parts: [] }],
		["one that has run out", { parts: [MADE, part(3, u32(50))] }],
		[
			"a critical part nobody knows",
			{ parts: [MADE, part(0x80 | 99, u32(1))] },
		],
		[
			"another key named as its maker",
			{
				parts: [
					MADE,
					part(33, Buffer.concat([Buffer.from([4]), Buffer.alloc(20, 1)])),
				],
			},
		],
		["something after it", { after: Buffer.from([0x89, 0, 0]) }],
	])("does not with %s", (_what, options) => {
		expect(signedBy(data, made(options), key, NOW)).toBe(false);
	});
	test("one that has not run out counts", () => {
		expect(
			signedBy(data, made({ parts: [MADE, part(3, u32(500))] }), key, NOW),
		).toBe(true);
	});
});
