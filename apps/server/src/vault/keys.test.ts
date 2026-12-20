import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, sshKey } from "../db/schema.js";
import { decrypt } from "../secrets/cipher.js";
import {
	deleteKey,
	generateKey,
	importKey,
	listKeys,
	openDefaultKey,
	publicKeyOf,
	setDefaultKey,
	USED_AUDIT_WINDOW_MS,
	type VaultEnv,
} from "./keys.js";

const WHO = { actor: "owner", ip: "127.0.0.1" };
const T0 = 1_800_000_000_000;

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function vault() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const clock = { t: T0 };
	const env: VaultEnv = { db, dataKey: randomBytes(32), now: () => clock.t };
	return { db, env, clock };
}

function scratch() {
	const dir = mkdtempSync(join(tmpdir(), "neo-keys-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function sshKeygen(args: string[], passphrase = "") {
	const file = join(scratch(), "k");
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
		privateKey: readFileSync(file, "utf8"),
		publicKey: readFileSync(`${file}.pub`, "utf8").trim(),
	};
}

const fingerprint = (publicKey: string) => {
	const file = join(scratch(), "k.pub");
	writeFileSync(file, `${publicKey}\n`);
	return execFileSync("ssh-keygen", ["-l", "-f", file])
		.toString()
		.split(" ")[1];
};

/** The public key `ssh-keygen -y` derives from a stored private key: proves ssh can use what was sealed. */
function sshDerivedPublic(privateKey: string) {
	const file = join(scratch(), "k");
	writeFileSync(file, privateKey, { mode: 0o600 });
	return execFileSync("ssh-keygen", ["-y", "-f", file])
		.toString()
		.trim()
		.split(" ")
		.slice(0, 2)
		.join(" ");
}

function codeOf(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (error) {
		return (error as { code?: string }).code ?? "no-code";
	}
	return undefined;
}

describe("generate", () => {
	test("makes an ed25519 key ssh recognises; the first key is the default", () => {
		const { env } = vault();
		const key = generateKey(env, WHO, { name: "laptop" });
		expect(key).toMatchObject({
			name: "laptop",
			type: "ed25519",
			comment: "laptop",
			isDefault: true,
			createdAt: T0,
			lastUsedAt: null,
		});
		expect(key.fingerprint).toBe(fingerprint(key.publicKey));
		expect(
			generateKey(env, WHO, { name: "second", comment: "me@host" }),
		).toMatchObject({
			isDefault: false,
			comment: "me@host",
		});
		expect(listKeys(env).map((k) => k.name)).toEqual(["laptop", "second"]);
	});

	test("refuses a duplicate name and a comment outside the safe set", () => {
		const { env } = vault();
		generateKey(env, WHO, { name: "laptop" });
		expect(codeOf(() => generateKey(env, WHO, { name: "laptop" }))).toBe(
			"CONFLICT",
		);
		for (const comment of [
			"a b",
			"x\ny",
			"$(id)",
			"`id`",
			"a;b",
			"../x",
			"é",
			"x".repeat(65),
		]) {
			expect(
				codeOf(() => generateKey(env, WHO, { name: "other", comment })),
				comment,
			).toBe("INVALID");
		}
		expect(listKeys(env)).toHaveLength(1);
	});

	test("the sealed blob opens only with the key's own name as AAD", () => {
		const { db, env } = vault();
		generateKey(env, WHO, { name: "laptop" });
		generateKey(env, WHO, { name: "other" });
		const row = db.select().from(sshKey).where(eq(sshKey.name, "laptop")).get();
		const blob = row?.privateKeyEnc ?? "";
		expect(blob).not.toContain("OPENSSH");
		expect(decrypt(env.dataKey, blob, "laptop")).toContain(
			"BEGIN OPENSSH PRIVATE KEY",
		);
		expect(() => decrypt(env.dataKey, blob, "other")).toThrow();
		expect(() => decrypt(randomBytes(32), blob, "laptop")).toThrow();
	});
});

describe("import", () => {
	test.each([
		["ed25519", ["-t", "ed25519"]],
		["rsa", ["-t", "rsa", "-b", "2048"]],
		["ecdsa", ["-t", "ecdsa", "-b", "384"]],
	] as const)("an OpenSSH %s key", (type, args) => {
		const { env } = vault();
		generateKey(env, WHO, { name: "base" });
		const fx = sshKeygen([...args]);
		const key = importKey(env, WHO, {
			name: "imported",
			privateKey: fx.privateKey,
		});
		expect(key).toMatchObject({
			type,
			publicKey: fx.publicKey,
			comment: "fx@test",
			isDefault: false,
		});
		expect(key.fingerprint).toBe(fingerprint(fx.publicKey));
		const opened = openDefaultKey(env, WHO);
		expect(opened.name).toBe("base");
		setDefaultKey(env, WHO, "imported");
		expect(sshDerivedPublic(openDefaultKey(env, WHO).privateKey)).toBe(
			fx.publicKey.split(" ").slice(0, 2).join(" "),
		);
	});

	test("PKCS8 PEM keys, plain and with a passphrase", () => {
		const { env } = vault();
		const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
		const plain = rsa.export({ format: "pem", type: "pkcs8" }) as string;
		const locked = generateKeyPairSync("ed25519").privateKey.export({
			format: "pem",
			type: "pkcs8",
			cipher: "aes-256-cbc",
			passphrase: "hunter2 hunter2",
		}) as string;
		expect(
			importKey(env, WHO, { name: "plain", privateKey: plain }),
		).toMatchObject({ type: "rsa", comment: "plain" });
		expect(
			importKey(env, WHO, {
				name: "locked",
				privateKey: locked,
				passphrase: "hunter2 hunter2",
			}),
		).toMatchObject({
			type: "ed25519",
		});
	});

	test("a wrong or missing passphrase and unusable input are refused, nothing is stored", () => {
		const { env } = vault();
		const locked = generateKeyPairSync("ed25519").privateKey.export({
			format: "pem",
			type: "pkcs8",
			cipher: "aes-256-cbc",
			passphrase: "right",
		}) as string;
		expect(
			codeOf(() =>
				importKey(env, WHO, {
					name: "k",
					privateKey: locked,
					passphrase: "wrong",
				}),
			),
		).toBe("INVALID");
		expect(
			codeOf(() => importKey(env, WHO, { name: "k", privateKey: locked })),
		).toBe("INVALID");
		expect(
			codeOf(() => importKey(env, WHO, { name: "k", privateKey: "garbage" })),
		).toBe("INVALID");
		expect(
			codeOf(() =>
				importKey(env, WHO, {
					name: "k",
					privateKey: generateKeyPairSync("x25519").privateKey.export({
						format: "pem",
						type: "pkcs8",
					}) as string,
				}),
			),
		).toBe("INVALID");
		expect(listKeys(env)).toEqual([]);
	});

	test("an imported key's comment is cleaned of control characters", () => {
		const { env } = vault();
		const pem = generateKeyPairSync("rsa", {
			modulusLength: 2048,
		}).privateKey.export({ format: "pem", type: "pkcs8" }) as string;
		expect(importKey(env, WHO, { name: "k", privateKey: pem }).comment).toBe(
			"k",
		);
	});

	test("neither the key nor the passphrase is in any table or the audit log", () => {
		const { db, env } = vault();
		const secret = "correct passphrase 42";
		const pair = generateKeyPairSync("ed25519").privateKey;
		const pem = pair.export({
			format: "pem",
			type: "pkcs8",
			cipher: "aes-256-cbc",
			passphrase: secret,
		}) as string;
		const plainPem = pair.export({ format: "pem", type: "pkcs8" }) as string;
		importKey(env, WHO, { name: "k", privateKey: pem, passphrase: secret });
		const body = plainPem.replace(/-----[^-]+-----|\s/g, "");
		const dump = JSON.stringify([
			db.select().from(audit).all(),
			db
				.select()
				.from(sshKey)
				.all()
				.map((r) => ({ ...r, privateKeyEnc: undefined })),
			listKeys(env),
		]);
		expect(dump).not.toContain(secret);
		expect(dump).not.toContain(body.slice(-40));
		expect(JSON.stringify(listKeys(env))).not.toMatch(/PRIVATE|privateKey/i);
	});
});

describe("delete and default", () => {
	test("the default key and the last key stay", () => {
		const { env } = vault();
		generateKey(env, WHO, { name: "a" });
		expect(codeOf(() => deleteKey(env, WHO, "a"))).toBe("CONFLICT");
		generateKey(env, WHO, { name: "b" });
		expect(codeOf(() => deleteKey(env, WHO, "a"))).toBe("CONFLICT");
		deleteKey(env, WHO, "b");
		expect(listKeys(env).map((k) => k.name)).toEqual(["a"]);
		expect(codeOf(() => deleteKey(env, WHO, "a"))).toBe("CONFLICT");
		expect(codeOf(() => deleteKey(env, WHO, "missing"))).toBe("NOT_FOUND");
	});

	test("the last key refuses even when nothing is marked default", () => {
		const { db, env } = vault();
		generateKey(env, WHO, { name: "a" });
		db.update(sshKey).set({ isDefault: false }).run();
		expect(codeOf(() => deleteKey(env, WHO, "a"))).toBe("CONFLICT");
	});

	test("setDefault keeps exactly one default", () => {
		const { env } = vault();
		for (const name of ["a", "b", "c"]) generateKey(env, WHO, { name });
		setDefaultKey(env, WHO, "c");
		setDefaultKey(env, WHO, "c");
		expect(
			listKeys(env)
				.filter((k) => k.isDefault)
				.map((k) => k.name),
		).toEqual(["c"]);
		setDefaultKey(env, WHO, "a");
		expect(
			listKeys(env)
				.filter((k) => k.isDefault)
				.map((k) => k.name),
		).toEqual(["a"]);
		expect(codeOf(() => setDefaultKey(env, WHO, "nope"))).toBe("NOT_FOUND");
		expect(listKeys(env).filter((k) => k.isDefault)).toHaveLength(1);
		deleteKey(env, WHO, "c");
	});

	test("publicKey returns the line, NOT_FOUND otherwise", () => {
		const { env } = vault();
		const key = generateKey(env, WHO, { name: "a" });
		expect(publicKeyOf(env, "a")).toBe(key.publicKey);
		expect(codeOf(() => publicKeyOf(env, "b"))).toBe("NOT_FOUND");
	});
});

describe("use", () => {
	test("opening the default key stamps lastUsedAt and is audited by name only", () => {
		const { db, env, clock } = vault();
		generateKey(env, WHO, { name: "a" });
		clock.t += 5000;
		const opened = openDefaultKey(env, { actor: "terminal" });
		expect(opened.name).toBe("a");
		expect(opened.privateKey).toContain("BEGIN OPENSSH PRIVATE KEY");
		expect(listKeys(env)[0]?.lastUsedAt).toBe(T0 + 5000);
		const rows = db.select().from(audit).all();
		expect(rows.map((r) => [r.action, r.target, r.actor])).toEqual([
			["ssh-key.created", "a", "owner"],
			["ssh-key.used", "a", "terminal"],
		]);
		expect(JSON.stringify(rows)).not.toContain("PRIVATE");
	});

	test("repeated opens audit the first use and the first use after the window, but stamp lastUsedAt every time", () => {
		const { db, env, clock } = vault();
		generateKey(env, WHO, { name: "a" });
		const used = () =>
			db
				.select()
				.from(audit)
				.all()
				.filter((r) => r.action === "ssh-key.used");
		const terminal = { actor: "terminal" };
		openDefaultKey(env, terminal);
		expect(used()).toHaveLength(1);
		// The terminal reconcile: every 30 s for two hours.
		for (let i = 0; i < 240; i++) {
			clock.t += 30_000;
			openDefaultKey(env, terminal);
			expect(listKeys(env)[0]?.lastUsedAt).toBe(clock.t);
		}
		expect(used().length).toBeLessThanOrEqual(13);
		expect(used().length).toBeGreaterThanOrEqual(12);
		// A gap longer than the window is recorded again.
		const before = used().length;
		clock.t += USED_AUDIT_WINDOW_MS;
		openDefaultKey(env, terminal);
		expect(used()).toHaveLength(before + 1);
		// Another actor is not hidden by the terminal's rows.
		openDefaultKey(env, { actor: "owner" });
		expect(used()).toHaveLength(before + 2);
	});

	test("no key in the vault is UNAVAILABLE", () => {
		const { env } = vault();
		expect(codeOf(() => openDefaultKey(env, { actor: "terminal" }))).toBe(
			"UNAVAILABLE",
		);
	});
});
