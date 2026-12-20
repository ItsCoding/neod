import { randomBytes } from "node:crypto";

/** The part of the vault the audit key needs. */
export interface KeyVault {
	available: boolean;
	has(name: string): boolean;
	get(name: string): { reveal(): string } | null;
	put(name: string, value: string): void;
}

export const AUDIT_KEY_NAME = "claude/approval-audit-key";

/**
 * The HMAC key of the audit rows: 32 random bytes made on first use and kept in the vault; none without the vault. A key
 * that is there but cannot be read right now is never replaced (the old hashes would stop matching): the answer is "no key" then,
 * and the row simply carries no hash.
 */
export function readAuditKey(vault: KeyVault): Buffer | undefined {
	if (!vault.available) return undefined;
	try {
		if (vault.has(AUDIT_KEY_NAME)) {
			const stored = vault.get(AUDIT_KEY_NAME)?.reveal();
			return stored === undefined ? undefined : Buffer.from(stored, "hex");
		}
		const fresh = randomBytes(32);
		vault.put(AUDIT_KEY_NAME, fresh.toString("hex"));
		return fresh;
	} catch {
		return undefined;
	}
}
