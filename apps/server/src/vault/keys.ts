import { randomUUID } from "node:crypto";
import {
	type GenerateKeyInput,
	type ImportKeyInput,
	NeoError,
	type SshKeyInfo,
} from "@neo/shared";
import { and, desc, eq } from "drizzle-orm";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import { audit as auditTable, sshKey } from "../db/schema.js";
import { decrypt, encrypt } from "../secrets/cipher.js";
import { generateEd25519 } from "../secrets/sshkey.js";
import { describeKey, parsePrivateKey, storablePrivate } from "./keyformat.js";

export interface VaultEnv {
	db: Db;
	/** Seals the private keys (AES-GCM, AAD = key name). */
	dataKey: Buffer;
	now: () => number;
}

/** Who is acting, for the audit row. */
export interface Actor {
	actor: string;
	ip?: string;
}

const COMMENT = /^[A-Za-z0-9@._-]{1,64}$/;
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]+/gu;

type Row = typeof sshKey.$inferSelect;

function typeOf(publicKey: string): SshKeyInfo["type"] {
	const prefix = publicKey.split(" ", 1)[0] ?? "";
	if (prefix === "ssh-ed25519") return "ed25519";
	if (prefix === "ssh-rsa") return "rsa";
	if (prefix.startsWith("ecdsa-sha2-")) return "ecdsa";
	throw new Error("the vault holds a key of an unknown type");
}

/** The public side only. The sealed private key is not a field of the result. */
function info(row: Row): SshKeyInfo {
	return {
		name: row.name,
		type: typeOf(row.publicKey),
		fingerprint: row.fingerprint,
		publicKey: row.publicKey,
		comment: row.publicKey.split(" ").slice(2).join(" "),
		isDefault: row.isDefault,
		createdAt: row.createdAt,
		lastUsedAt: row.lastUsedAt,
	};
}

const audit = (env: VaultEnv, who: Actor, action: string, name: string) =>
	writeAudit(env.db, env.now(), { ...who, action, target: name });

function find(env: VaultEnv, name: string): Row | undefined {
	return env.db.select().from(sshKey).where(eq(sshKey.name, name)).get();
}

function mustFind(env: VaultEnv, name: string): Row {
	const row = find(env, name);
	if (!row) throw new NeoError("NOT_FOUND", `No key named ${name}`);
	return row;
}

export function listKeys(env: VaultEnv): SshKeyInfo[] {
	return env.db
		.select()
		.from(sshKey)
		.orderBy(sshKey.createdAt, sshKey.name)
		.all()
		.map(info);
}

export function publicKeyOf(env: VaultEnv, name: string): string {
	return mustFind(env, name).publicKey;
}

/** The row id of a key, by its name: what a lasting choice of a key stores (a new key of the same name is another key). */
export function keyIdOf(env: VaultEnv, name: string): string {
	return mustFind(env, name).id;
}

/** The public side of the key with this row id; null when it was deleted. */
export function keyOfId(env: VaultEnv, id: string): SshKeyInfo | null {
	const row = env.db.select().from(sshKey).where(eq(sshKey.id, id)).get();
	return row ? info(row) : null;
}

/** The private half of the key with this row id, for a connection that is about to be made; null when it was deleted. */
export function privateKeyOf(
	env: VaultEnv,
	who: Actor,
	id: string,
): string | null {
	const row = env.db.select().from(sshKey).where(eq(sshKey.id, id)).get();
	return row ? opened(env, who, row) : null;
}

/** The first key in the vault becomes the default. */
function add(
	env: VaultEnv,
	who: Actor,
	action: string,
	name: string,
	material: { privateKey: string; publicKey: string; fingerprint: string },
): SshKeyInfo {
	return env.db.$client
		.transaction(() => {
			if (find(env, name)) {
				throw new NeoError("CONFLICT", `A key named ${name} already exists`);
			}
			const hasDefault = env.db
				.select()
				.from(sshKey)
				.where(eq(sshKey.isDefault, true))
				.get();
			const row: Row = {
				id: randomUUID(),
				name,
				publicKey: material.publicKey,
				privateKeyEnc: encrypt(env.dataKey, material.privateKey, name),
				fingerprint: material.fingerprint,
				isDefault: !hasDefault,
				createdAt: env.now(),
				lastUsedAt: null,
			};
			env.db.insert(sshKey).values(row).run();
			audit(env, who, action, name);
			return info(row);
		})
		.immediate();
}

export function generateKey(
	env: VaultEnv,
	who: Actor,
	input: GenerateKeyInput,
): SshKeyInfo {
	const comment = input.comment ?? input.name;
	if (!COMMENT.test(comment)) {
		throw new NeoError(
			"INVALID",
			"The comment may only contain letters, digits and @ . _ -, up to 64 characters",
		);
	}
	return add(env, who, "ssh-key.created", input.name, generateEd25519(comment));
}

/** The passphrase is used here to decrypt and nowhere else: only the unencrypted key is sealed. */
export function importKey(
	env: VaultEnv,
	who: Actor,
	input: ImportKeyInput,
): SshKeyInfo {
	const { key, comment } = parsePrivateKey(input.privateKey, input.passphrase);
	const label =
		comment.replace(CONTROL, " ").trim().slice(0, 200) || input.name;
	const described = describeKey(key, label);
	return add(env, who, "ssh-key.imported", input.name, {
		...described,
		privateKey: storablePrivate(key, label),
	});
}

/** Refused for the default key and for the last key. */
export function deleteKey(env: VaultEnv, who: Actor, name: string): void {
	env.db.$client
		.transaction(() => {
			const row = mustFind(env, name);
			if (row.isDefault) {
				throw new NeoError(
					"CONFLICT",
					"This is the default key: make another key the default first",
				);
			}
			if (env.db.select().from(sshKey).all().length <= 1) {
				throw new NeoError(
					"CONFLICT",
					"This is the only key: the vault keeps at least one",
				);
			}
			env.db.delete(sshKey).where(eq(sshKey.name, name)).run();
			audit(env, who, "ssh-key.deleted", name);
		})
		.immediate();
}

export function setDefaultKey(env: VaultEnv, who: Actor, name: string): void {
	env.db.$client
		.transaction(() => {
			mustFind(env, name);
			env.db
				.update(sshKey)
				.set({ isDefault: false })
				.where(eq(sshKey.isDefault, true))
				.run();
			env.db
				.update(sshKey)
				.set({ isDefault: true })
				.where(eq(sshKey.name, name))
				.run();
			audit(env, who, "ssh-key.default", name);
		})
		.immediate();
}

/** One `ssh-key.used` row per key and actor per this window: the terminal opens the key for every reconcile (every 30 s). */
export const USED_AUDIT_WINDOW_MS = 10 * 60_000;

/** True when no `ssh-key.used` row of this actor for this key is younger than the window (first use, or use after a gap). */
function usedAuditDue(env: VaultEnv, who: Actor, name: string): boolean {
	const last = env.db
		.select({ ts: auditTable.ts })
		.from(auditTable)
		.where(
			and(
				eq(auditTable.action, "ssh-key.used"),
				eq(auditTable.target, name),
				eq(auditTable.actor, who.actor),
			),
		)
		.orderBy(desc(auditTable.ts))
		.limit(1)
		.get();
	return !last || env.now() - last.ts >= USED_AUDIT_WINDOW_MS;
}

/** The default key with its private half opened. Only `SshIdentity` calls this; it never reaches a router. */
export function openDefaultKey(
	env: VaultEnv,
	who: Actor,
): { name: string; privateKey: string } {
	const row = env.db
		.select()
		.from(sshKey)
		.where(eq(sshKey.isDefault, true))
		.get();
	if (!row)
		throw new NeoError("UNAVAILABLE", "The vault has no default SSH key");
	return { name: row.name, privateKey: opened(env, who, row) };
}

/** Decrypts a key's private half and records the use. */
function opened(env: VaultEnv, who: Actor, row: Row): string {
	const privateKey = decrypt(env.dataKey, row.privateKeyEnc, row.name);
	// lastUsedAt is stamped on every use; the audit row is rate-limited.
	if (usedAuditDue(env, who, row.name))
		audit(env, who, "ssh-key.used", row.name);
	env.db
		.update(sshKey)
		.set({ lastUsedAt: env.now() })
		.where(eq(sshKey.id, row.id))
		.run();
	return privateKey;
}
