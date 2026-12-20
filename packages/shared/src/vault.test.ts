import { describe, expect, test } from "vitest";
import {
	GenerateKeyInput,
	ImportKeyInput,
	KeyNameInput,
	KnownHost,
	RemoveKnownHostInput,
	SshKeyInfo,
} from "./vault.js";

const key = {
	name: "laptop",
	type: "ed25519",
	fingerprint: `SHA256:${"A".repeat(43)}`,
	publicKey: "ssh-ed25519 AAAA neod",
	comment: "neo",
	isDefault: true,
	createdAt: 1,
	lastUsedAt: null,
};

describe("SshKeyInfo", () => {
	test("accepts a canonical key", () => {
		expect(SshKeyInfo.safeParse(key).success).toBe(true);
	});

	test("rejects a bad fingerprint and a bad type", () => {
		expect(
			SshKeyInfo.safeParse({ ...key, fingerprint: "MD5:ab" }).success,
		).toBe(false);
		expect(SshKeyInfo.safeParse({ ...key, type: "dsa" }).success).toBe(false);
	});
});

describe("key names", () => {
	test.each(["../x", "a b", "A", "a/b", "", "a\nb", "$(id)", "x".repeat(64)])(
		"rejects %j everywhere",
		(name) => {
			expect(GenerateKeyInput.safeParse({ name }).success).toBe(false);
			expect(ImportKeyInput.safeParse({ name, privateKey: "k" }).success).toBe(
				false,
			);
			expect(KeyNameInput.safeParse({ name }).success).toBe(false);
		},
	);

	test("accepts canonical inputs", () => {
		expect(
			GenerateKeyInput.safeParse({ name: "laptop", comment: "neo" }).success,
		).toBe(true);
		expect(
			ImportKeyInput.safeParse({
				name: "laptop",
				privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----",
				passphrase: "pw",
			}).success,
		).toBe(true);
		expect(KeyNameInput.safeParse({ name: "laptop" }).success).toBe(true);
	});

	test("a comment with a control character is rejected", () => {
		expect(
			GenerateKeyInput.safeParse({ name: "laptop", comment: "a\nb" }).success,
		).toBe(false);
	});
});

describe("known hosts", () => {
	test("accepts a canonical entry", () => {
		expect(
			KnownHost.safeParse({
				host: "localhost",
				port: 22,
				keyType: "ssh-ed25519",
				fingerprint: "SHA256:abc",
				firstSeenAt: 1,
			}).success,
		).toBe(true);
	});

	test("remove accepts host and port, rejects hostile values", () => {
		expect(
			RemoveKnownHostInput.safeParse({ host: "localhost", port: 22 }).success,
		).toBe(true);
		expect(
			RemoveKnownHostInput.safeParse({ host: "::1", port: 2226 }).success,
		).toBe(true);
		for (const host of ["", "a b", "a\nb", "a\0b"]) {
			expect(RemoveKnownHostInput.safeParse({ host, port: 22 }).success).toBe(
				false,
			);
		}
		for (const port of [0, 65_536, 22.5]) {
			expect(
				RemoveKnownHostInput.safeParse({ host: "localhost", port }).success,
			).toBe(false);
		}
	});
});
