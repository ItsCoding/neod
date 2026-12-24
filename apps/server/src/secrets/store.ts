import { createHmac, hkdfSync } from "node:crypto";
import { NeoError } from "@neo/shared";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { sealedSecret } from "../db/schema.js";
import { decrypt, encrypt } from "./cipher.js";
import { Secret } from "./secret.js";

// Upper case is allowed (plan: lower case only): the name of an env secret ends in the variable's own key, which is case sensitive.
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9/._:-]{0,200}$/;

/**
 * Secrets sealed under neo's data key (AES-256-GCM, the name is the AAD). A blob only opens under its own name, so a
 * row moved to another name is useless. Without the key file every call is UNAVAILABLE: nothing falls back to plain
 * text. Names are paths such as `stack/<id>/env/<KEY>`.
 */
export class SecretStore {
	constructor(
		private readonly db: Db,
		private readonly key: Buffer | undefined,
		private readonly clock: () => number = Date.now,
	) {}

	/** Whether secrets can be stored at all (the key is loaded). */
	get available(): boolean {
		return this.key !== undefined;
	}

	private need(): Buffer {
		if (!this.key)
			throw new NeoError("UNAVAILABLE", "the secret key is not loaded");
		return this.key;
	}

	private checked(name: string): string {
		if (!NAME_RE.test(name))
			throw new NeoError("INVALID", "not a valid secret name");
		return name;
	}

	/**
	 * HMAC-SHA-256 of `data`, hex, under a key made from the data key for `purpose` alone (HKDF): a name for a value that
	 * tells nothing about it to whoever does not hold this server's key.
	 */
	mac(purpose: string, data: string | Buffer): string {
		const key = Buffer.from(
			hkdfSync("sha256", this.need(), Buffer.alloc(0), purpose, 32),
		);
		return createHmac("sha256", key).update(data).digest("hex");
	}

	put(name: string, value: string): void {
		const blob = encrypt(this.need(), value, this.checked(name));
		const now = this.clock();
		this.db
			.insert(sealedSecret)
			.values({ name, blob, updatedAt: now })
			.onConflictDoUpdate({
				target: sealedSecret.name,
				set: { blob, updatedAt: now },
			})
			.run();
	}

	get(name: string): Secret | null {
		const key = this.need();
		const row = this.db
			.select()
			.from(sealedSecret)
			.where(eq(sealedSecret.name, this.checked(name)))
			.get();
		return row ? new Secret(decrypt(key, row.blob, name)) : null;
	}

	has(name: string): boolean {
		return (
			this.db
				.select({ name: sealedSecret.name })
				.from(sealedSecret)
				.where(eq(sealedSecret.name, this.checked(name)))
				.get() !== undefined
		);
	}

	updatedAt(name: string): number | null {
		return (
			this.db
				.select({ at: sealedSecret.updatedAt })
				.from(sealedSecret)
				.where(eq(sealedSecret.name, this.checked(name)))
				.get()?.at ?? null
		);
	}

	delete(name: string): void {
		this.db
			.delete(sealedSecret)
			.where(eq(sealedSecret.name, this.checked(name)))
			.run();
	}

	/** The names (and ages) of the secrets below `prefix`, oldest first. No values. */
	list(prefix: string): { name: string; updatedAt: number }[] {
		if (prefix === "" || !NAME_RE.test(prefix.replace(/\/$/, "x")))
			throw new NeoError("INVALID", "not a valid secret prefix");
		return this.db
			.select({ name: sealedSecret.name, updatedAt: sealedSecret.updatedAt })
			.from(sealedSecret)
			.where(sql`substr(${sealedSecret.name}, 1, ${prefix.length}) = ${prefix}`)
			.orderBy(sealedSecret.updatedAt)
			.all();
	}

	/** Removes every secret whose name starts with `prefix` (`stack/<id>/`); a prefix is never a pattern. */
	deletePrefix(prefix: string): void {
		if (prefix === "" || !NAME_RE.test(prefix.replace(/\/$/, "x")))
			throw new NeoError("INVALID", "not a valid secret prefix");
		this.db
			.delete(sealedSecret)
			.where(sql`substr(${sealedSecret.name}, 1, ${prefix.length}) = ${prefix}`)
			.run();
	}
}
