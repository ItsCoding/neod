import { execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generateEd25519 } from "./sshkey.js";

/** An SSH wire string at `at`: its value and the offset just past it. */
function readString(data: Buffer, at: number): { value: Buffer; end: number } {
	const length = data.readUInt32BE(at);
	return {
		value: data.subarray(at + 4, at + 4 + length),
		end: at + 4 + length,
	};
}

/** Reads the 32-byte ed25519 seed out of an unencrypted OpenSSH private key (PROTOCOL.key). */
function openSshSeed(pem: string): Buffer {
	const body = Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ""), "base64");
	let at = "openssh-key-v1\0".length;
	for (let field = 0; field < 3; field++) {
		at = readString(body, at).end; // cipher, kdf, kdf options
	}
	at += 4; // key count
	const privateSection = readString(body, readString(body, at).end).value;
	// check, check, key type, public key, seed || public key, comment
	const keyType = readString(privateSection, 8);
	const publicKey = readString(privateSection, keyType.end);
	return readString(privateSection, publicKey.end).value.subarray(0, 32);
}

describe("generateEd25519", () => {
	it("produces a one-line OpenSSH ed25519 public key with the comment", () => {
		const { publicKey } = generateEd25519("neo-home-os");
		expect(publicKey).toMatch(
			/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/=]+ neo-home-os$/,
		);
	});

	it("produces a SHA256 fingerprint without padding", () => {
		expect(generateEd25519("neo-test").fingerprint).toMatch(
			/^SHA256:[A-Za-z0-9+/]{43}$/,
		);
	});

	it("produces a private key that ssh-keygen accepts and derives the same public key from", () => {
		const { publicKey, privateKey } = generateEd25519("neo-test");
		const dir = mkdtempSync(join(tmpdir(), "neo-sshkey-"));
		try {
			const path = join(dir, "id_ed25519");
			writeFileSync(path, privateKey, { mode: 0o600 });
			const derived = execFileSync("ssh-keygen", ["-y", "-f", path], {
				encoding: "utf8",
			});
			const [type, blob] = derived.trim().split(" ");
			expect(`${type} ${blob}`).toBe(
				publicKey.split(" ").slice(0, 2).join(" "),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("produces a private key whose signatures verify with the public key", () => {
		const { publicKey, privateKey } = generateEd25519("neo-test");
		// node:crypto cannot read the OpenSSH private format, so the seed is taken out of it and wrapped as PKCS8.
		const seed = openSshSeed(privateKey);
		const pkcs8 = Buffer.concat([
			Buffer.from("302e020100300506032b657004220420", "hex"),
			seed,
		]);
		// The raw ed25519 public key is the last 32 bytes of the base64 SSH blob.
		const [, encoded = ""] = publicKey.split(" ");
		const blob = Buffer.from(encoded, "base64");
		const x = blob.subarray(blob.length - 32).toString("base64url");
		const message = Buffer.from("neo");
		const signature = sign(
			null,
			message,
			createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" }),
		);
		expect(
			verify(
				null,
				message,
				createPublicKey({
					key: { kty: "OKP", crv: "Ed25519", x },
					format: "jwk",
				}),
				signature,
			),
		).toBe(true);
	});

	it("frames the private key as an OpenSSH PEM", () => {
		const { privateKey } = generateEd25519("neo-test");
		expect(privateKey.startsWith("-----BEGIN OPENSSH PRIVATE KEY-----\n")).toBe(
			true,
		);
		expect(privateKey.endsWith("-----END OPENSSH PRIVATE KEY-----\n")).toBe(
			true,
		);
	});

	it("never returns the same key twice", () => {
		expect(generateEd25519("a").publicKey).not.toBe(
			generateEd25519("a").publicKey,
		);
	});

	it.each(["has space", "", "x".repeat(65), "new\nline"])(
		"rejects the comment %j",
		(comment) => {
			expect(() => generateEd25519(comment)).toThrow(/comment/);
		},
	);

	it("rejects a comment containing a NUL byte", () => {
		expect(() => generateEd25519("a\0b")).toThrow(/comment/);
	});

	it("never logs the private key", () => {
		const logs: unknown[] = [];
		const original = console.log;
		console.log = (...args: unknown[]) => {
			logs.push(args);
		};
		try {
			generateEd25519("neo-log-check");
		} finally {
			console.log = original;
		}
		expect(logs).toHaveLength(0);
	});
});
