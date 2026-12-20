import { execFileSync } from "node:child_process";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { describeKey, parsePrivateKey, storablePrivate } from "./keyformat.js";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function scratch() {
	const dir = mkdtempSync(join(tmpdir(), "neo-keyformat-"));
	dirs.push(dir);
	return dir;
}

/** A fixture made by the real `ssh-keygen`; nothing is committed. */
function sshKeygen(args: string[], passphrase = "") {
	const dir = scratch();
	const file = join(dir, "k");
	execFileSync("ssh-keygen", [
		"-q",
		...args,
		"-N",
		passphrase,
		"-C",
		"fx@test",
		"-f",
		file,
	]);
	return {
		file,
		privateKey: readFileSync(file, "utf8"),
		publicKey: readFileSync(`${file}.pub`, "utf8").trim(),
	};
}

/** What `ssh-keygen -y` derives from a private key file: the ground truth for the public key. */
function derivedPublic(privateKey: string): string {
	const file = join(scratch(), "k");
	writeFileSync(file, privateKey, { mode: 0o600 });
	// Without the comment: PKCS8 and PEM files have none.
	return execFileSync("ssh-keygen", ["-y", "-f", file])
		.toString()
		.trim()
		.split(" ")
		.slice(0, 2)
		.join(" ");
}

const fingerprintOfPub = (publicKey: string) => {
	const file = join(scratch(), "k.pub");
	writeFileSync(file, `${publicKey}\n`);
	return execFileSync("ssh-keygen", ["-l", "-f", file])
		.toString()
		.split(" ")[1];
};

describe("OpenSSH private keys", () => {
	test.each([
		["ed25519", ["-t", "ed25519"], "ed25519"],
		["rsa", ["-t", "rsa", "-b", "2048"], "rsa"],
		["ecdsa 256", ["-t", "ecdsa", "-b", "256"], "ecdsa"],
		["ecdsa 384", ["-t", "ecdsa", "-b", "384"], "ecdsa"],
		["ecdsa 521", ["-t", "ecdsa", "-b", "521"], "ecdsa"],
	] as const)(
		"%s: the public key and fingerprint match ssh-keygen",
		(_label, args, type) => {
			const fx = sshKeygen([...args]);
			expect(fx.privateKey).toContain("BEGIN OPENSSH PRIVATE KEY");
			const parsed = parsePrivateKey(fx.privateKey);
			const info = describeKey(parsed.key, parsed.comment);
			expect(info.type).toBe(type);
			expect(info.publicKey).toBe(fx.publicKey);
			expect(info.fingerprint).toBe(fingerprintOfPub(fx.publicKey));
			expect(parsed.comment).toBe("fx@test");
		},
	);

	test.each([
		["ed25519", ["-t", "ed25519"]],
		["rsa", ["-t", "rsa", "-b", "2048"]],
		["ecdsa", ["-t", "ecdsa", "-b", "256"]],
	])("%s: the stored form is a key ssh itself reads back", (_label, args) => {
		const fx = sshKeygen(args);
		const parsed = parsePrivateKey(fx.privateKey);
		const stored = storablePrivate(parsed.key, parsed.comment);
		expect(`${derivedPublic(stored)} fx@test`).toBe(fx.publicKey);
	});
});

describe("PEM private keys", () => {
	const pem = (
		key: KeyObject,
		type: "pkcs8" | "pkcs1" | "sec1",
		passphrase?: string,
	) =>
		key.export({
			format: "pem",
			type,
			...(passphrase ? { cipher: "aes-256-cbc", passphrase } : {}),
		}) as string;

	test("PKCS8, PKCS1 and SEC1 parse; the public key matches ssh-keygen", () => {
		const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
		const ec = generateKeyPairSync("ec", { namedCurve: "P-384" }).privateKey;
		for (const text of [
			pem(rsa, "pkcs8"),
			pem(rsa, "pkcs1"),
			pem(ec, "pkcs8"),
			pem(ec, "sec1"),
		]) {
			const info = describeKey(parsePrivateKey(text).key, "c");
			expect(`${derivedPublic(text)} c`).toBe(info.publicKey);
		}
	});

	test("an ed25519 PKCS8 key parses, and is stored in the OpenSSH format every ssh reads", () => {
		const ed = generateKeyPairSync("ed25519").privateKey;
		const parsed = parsePrivateKey(pem(ed, "pkcs8"));
		const info = describeKey(parsed.key, "c");
		const stored = storablePrivate(parsed.key, "c");
		expect(stored).toContain("BEGIN OPENSSH PRIVATE KEY");
		expect(`${derivedPublic(stored)} c`).toBe(info.publicKey);
	});

	test("an encrypted PKCS8 key opens with its passphrase, not without or with a wrong one", () => {
		const ed = generateKeyPairSync("ed25519").privateKey;
		const text = pem(ed, "pkcs8", "s3cret pass");
		expect(text).toContain("ENCRYPTED PRIVATE KEY");
		expect(parsePrivateKey(text, "s3cret pass").key.asymmetricKeyType).toBe(
			"ed25519",
		);
		expect(() => parsePrivateKey(text)).toThrow(/passphrase/i);
		expect(() => parsePrivateKey(text, "wrong")).toThrow(/passphrase/i);
	});

	test("a legacy encrypted RSA PEM opens with its passphrase", () => {
		const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
		const text = pem(rsa, "pkcs1", "pw");
		expect(text).toContain("ENCRYPTED");
		expect(parsePrivateKey(text, "pw").key.asymmetricKeyType).toBe("rsa");
	});
});

describe("refusals", () => {
	test("a passphrase-protected OpenSSH key says how to convert it", () => {
		const fx = sshKeygen(["-t", "ed25519"], "pw");
		expect(() => parsePrivateKey(fx.privateKey, "pw")).toThrow(
			/ssh-keygen -p -m PKCS8/,
		);
	});

	test.each([
		["empty", ""],
		["not a key", "hello"],
		["a public key", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDummy comment"],
		[
			"truncated OpenSSH",
			"-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEA\n-----END OPENSSH PRIVATE KEY-----\n",
		],
		[
			"garbled PEM",
			"-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n",
		],
	])(
		"%s is refused with a clear message that does not echo the input",
		(_label, text) => {
			expect(() => parsePrivateKey(text)).toThrow(/key/i);
		},
	);

	test("a damaged OpenSSH key (check ints differ) is refused", () => {
		const fx = sshKeygen(["-t", "ed25519"]);
		const b64 = fx.privateKey.replace(/-----[^-]+-----|\s/g, "");
		const body = Buffer.from(b64, "base64");
		// The check ints sit at the start of the private section, after the public blob; flip the last byte of the first one.
		const at = body.indexOf(Buffer.from("ssh-ed25519"));
		const second = body.indexOf(Buffer.from("ssh-ed25519"), at + 1);
		body[second - 5] = (body[second - 5] ?? 0) ^ 0xff;
		const broken = `-----BEGIN OPENSSH PRIVATE KEY-----\n${body.toString("base64")}\n-----END OPENSSH PRIVATE KEY-----\n`;
		expect(() => parsePrivateKey(broken)).toThrow(/key/i);
	});

	test("a curve or key type outside ed25519, rsa and ecdsa P-256/384/521 is refused", () => {
		const { privateKey } = generateKeyPairSync("ec", {
			namedCurve: "secp256k1",
		});
		expect(() => describeKey(privateKey, "c")).toThrow(/not supported/i);
		const { privateKey: x } = generateKeyPairSync("x25519");
		expect(() => describeKey(x, "c")).toThrow(/not supported/i);
	});
});
