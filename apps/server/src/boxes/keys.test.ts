import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { SecretStore } from "../secrets/store.js";
import {
	controlKeyName,
	deleteBoxKeys,
	hashSecret,
	hmacMatches,
	loadControlKey,
	makeBoxKeys,
	newAdoptionSecret,
	newBoxId,
	plainPublicKey,
	readyHmac,
	saveBoxKeys,
	terminalKeyName,
} from "./keys.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function secrets(): SecretStore {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	return new SecretStore(db, Buffer.alloc(32, 7));
}

describe("keys", () => {
	test("two different ed25519 pairs, public halves without a comment", () => {
		const keys = makeBoxKeys();
		expect(keys.control.publicKey).toMatch(
			/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/,
		);
		expect(keys.terminal.publicKey).toMatch(
			/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/,
		);
		expect(keys.control.publicKey).not.toBe(keys.terminal.publicKey);
		expect(keys.control.privateKey).toContain("BEGIN OPENSSH PRIVATE KEY");
		expect(plainPublicKey("ssh-ed25519 AAAA comment here")).toBe(
			"ssh-ed25519 AAAA",
		);
	});

	test("the private halves go to the secret store, and come back or go away", () => {
		const store = secrets();
		const keys = makeBoxKeys();
		saveBoxKeys(store, "box-0000000a", keys);
		expect(loadControlKey(store, "box-0000000a")).toBe(keys.control.privateKey);
		expect(store.get(terminalKeyName("box-0000000a"))?.reveal()).toBe(
			keys.terminal.privateKey,
		);
		deleteBoxKeys(store, "box-0000000a");
		expect(loadControlKey(store, "box-0000000a")).toBeNull();
		expect(store.has(terminalKeyName("box-0000000a"))).toBe(false);
		expect(controlKeyName("box-0000000a")).toBe("box/box-0000000a/ssh");
	});

	test("the private key matches its public half (ssh-keygen reads it)", () => {
		const keys = makeBoxKeys();
		const dir = mkdtempSync(join(tmpdir(), "neo-box-keys-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const file = join(dir, "id");
		writeFileSync(file, keys.control.privateKey, { mode: 0o600 });
		const derived = execFileSync("ssh-keygen", ["-y", "-f", file], {
			encoding: "utf8",
		}).trim();
		expect(plainPublicKey(derived)).toBe(keys.control.publicKey);
	});
});

describe("the secret and its proof", () => {
	test("a secret is 64 hex digits, never the same twice; the hash is SHA-256 of the text", () => {
		const a = newAdoptionSecret();
		expect(a).toMatch(/^[0-9a-f]{64}$/);
		expect(newAdoptionSecret()).not.toBe(a);
		expect(hashSecret("abc")).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
	});

	test("an id is box- and 8 hex digits", () => {
		expect(newBoxId()).toMatch(/^box-[0-9a-f]{8}$/);
	});

	const ready = {
		machineId: "0123456789abcdef0123456789abcdef",
		port: 22,
		hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample",
	};

	test("the proof is the HMAC that openssl makes, so the script can make it", () => {
		const hash = hashSecret("s".repeat(64));
		const message = `neo-box-ready\n${ready.machineId}\n22\n${ready.hostKey}`;
		const theirs = execFileSync(
			"openssl",
			["dgst", "-sha256", "-hmac", hash, "-hex"],
			{ input: message, encoding: "utf8" },
		)
			.trim()
			.split(/\s+/)
			.pop();
		expect(readyHmac(hash, ready)).toBe(theirs);
	});

	test("compares in constant time and refuses another length", () => {
		const hash = hashSecret("x");
		const good = readyHmac(hash, ready);
		expect(hmacMatches(good, good)).toBe(true);
		expect(hmacMatches(good, readyHmac(hash, { ...ready, port: 23 }))).toBe(
			false,
		);
		expect(hmacMatches(good, good.slice(1))).toBe(false);
		expect(hmacMatches(good, "")).toBe(false);
	});
});
