import {
	createHash,
	createHmac,
	randomBytes,
	randomUUID,
	timingSafeEqual,
} from "node:crypto";
import { NeoError, PROJECT, type TotpStatus } from "@neo/shared";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { owner, totpRecoveryCode } from "../db/schema.js";
import { decrypt, encrypt } from "../secrets/cipher.js";
import { writeAudit } from "./audit.js";
import { clearCodeWithPasskeyFlag } from "./passkeys.js";

const STEP_MS = 30_000;
const DIGITS = 6;
const SECRET_BYTES = 20;
const RECOVERY_CODES = 10;
const OWNER = "owner";
const AAD_ACTIVE = "owner-totp";
const AAD_PENDING = "owner-totp-pending";
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
// 30 symbols without i, l, o, u, 0, 1; 240 = 8 * 30 is the cut-off that keeps `byte % 30` uniform.
const RECOVERY_ALPHABET = "23456789abcdefghjkmnpqrstvwxyz";
/** Five groups of five; codes of two groups, shown before, stay good until they are used. */
const RECOVERY_RE = /^[a-z2-9]{5}(?:-[a-z2-9]{5}|(?:-[a-z2-9]{5}){4})$/;

/** RFC 4648 base32 without padding (20 bytes is exactly 32 characters). */
export function base32(bytes: Buffer): string {
	let bits = 0;
	let value = 0;
	let out = "";
	for (const byte of bytes) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			out += B32[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) out += B32[(value << (5 - bits)) & 31];
	return out;
}

/** RFC 4226 HOTP with HMAC-SHA1 at counter `step` (RFC 6238: the counter is the 30 s time step). */
export function totpAt(secret: Buffer, step: number): string {
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(step));
	const mac = createHmac("sha1", secret).update(counter).digest();
	const offset = (mac[19] as number) & 0x0f;
	const binary = mac.readUInt32BE(offset) & 0x7fffffff;
	return String(binary % 10 ** DIGITS).padStart(DIGITS, "0");
}

const equalText = (a: string, b: string) =>
	a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The time step `code` is valid for (the current one or one either side), or null. All three are compared, whatever matches. */
export function matchStep(
	secret: Buffer,
	code: string,
	nowMs: number,
): number | null {
	const current = Math.floor(nowMs / STEP_MS);
	let match: number | null = null;
	for (const step of [current - 1, current, current + 1]) {
		if (equalText(totpAt(secret, step), code)) match = step;
	}
	return match;
}

const RECOVERY_LENGTH = 25;

/** `xxxxx-xxxxx-xxxxx-xxxxx-xxxxx`, lowercase, 30 symbols without look-alikes: about 122 bits. */
export function newRecoveryCode(): string {
	let chars = "";
	while (chars.length < RECOVERY_LENGTH) {
		for (const byte of randomBytes(32)) {
			if (byte < 240 && chars.length < RECOVERY_LENGTH) {
				chars += RECOVERY_ALPHABET[byte % 30];
			}
		}
	}
	return (chars.match(/.{5}/g) as string[]).join("-");
}

export const isRecoveryCode = (code: string) => RECOVERY_RE.test(code);

const hashRecovery = (code: string) =>
	createHash("sha256").update(code).digest("hex");

export interface Totp {
	/** On exactly when the secret and the enabled flag are both there. */
	enabled(): boolean;
	status(): TotpStatus;
	/** Stores a fresh pending secret (replacing an earlier one). */
	begin(label: string): { secret: string; otpauthUri: string };
	/** Checks `code` against the pending secret, turns TOTP on and returns the recovery codes, once. */
	confirm(code: string): string[];
	/**
	 * True for a 6-digit code of a time step not used before, or for an unused recovery code, which is then spent.
	 * `beforeSpending` runs for a recovery code that would be spent: when it throws, the code is kept.
	 */
	verify(code: string, beforeSpending?: () => void): boolean;
	/**
	 * Turns TOTP off and forgets the secret, the pending secret, the step and the recovery codes. "Ask for the code with a passkey"
	 * goes with it, in the same transaction (spec 3.2); `by` is the audit's account of who did it.
	 */
	clear(by?: "panel" | "cli"): void;
}

/** Without `dataKey` nothing can be sealed or opened, so setup and code checks answer UNAVAILABLE. */
export function createTotp(
	db: Db,
	dataKey: Buffer | undefined,
	now: () => number,
): Totp {
	const key = () => {
		if (!dataKey) {
			throw new NeoError(
				"UNAVAILABLE",
				"Two-factor authentication needs the data key (secret.key)",
			);
		}
		return dataKey;
	};
	const row = () => db.select().from(owner).get();
	const isOn = () => {
		const r = row();
		return r?.totpSecretEnc != null && r.totpEnabledAt != null;
	};
	const invalid = () => new NeoError("INVALID", "Invalid code");

	/** Stores `step` as the newest accepted one; false when a code for this step or a later one was accepted before. */
	const claimStep = (step: number) =>
		db
			.update(owner)
			.set({ totpLastStep: step })
			.where(
				and(
					eq(owner.id, OWNER),
					or(isNull(owner.totpLastStep), lt(owner.totpLastStep, step)),
				),
			)
			.run().changes === 1;

	const unusedRecoveryCode = (code: string) =>
		db
			.select({ usedAt: totpRecoveryCode.usedAt })
			.from(totpRecoveryCode)
			.where(eq(totpRecoveryCode.codeHash, hashRecovery(code)))
			.get()?.usedAt === null;

	const spendRecoveryCode = (code: string) =>
		db
			.update(totpRecoveryCode)
			.set({ usedAt: now() })
			.where(
				and(
					eq(totpRecoveryCode.codeHash, hashRecovery(code)),
					isNull(totpRecoveryCode.usedAt),
				),
			)
			.run().changes === 1;

	return {
		enabled: isOn,

		status() {
			if (!isOn()) return { enabled: false, recoveryCodesRemaining: 0 };
			const unused = db
				.select({ n: sql<number>`count(*)` })
				.from(totpRecoveryCode)
				.where(isNull(totpRecoveryCode.usedAt))
				.get();
			return { enabled: true, recoveryCodesRemaining: unused?.n ?? 0 };
		},

		begin(label) {
			const k = key();
			if (isOn()) {
				throw new NeoError(
					"CONFLICT",
					"Two-factor authentication is already on; turn it off first",
				);
			}
			const secret = randomBytes(SECRET_BYTES);
			const encoded = base32(secret);
			const changed = db
				.update(owner)
				.set({
					totpPendingEnc: encrypt(k, secret.toString("hex"), AAD_PENDING),
				})
				.run().changes;
			if (changed === 0)
				throw new NeoError("NOT_FOUND", "There is no owner yet");
			const params = new URLSearchParams({
				secret: encoded,
				issuer: PROJECT.name,
				algorithm: "SHA1",
				digits: String(DIGITS),
				period: String(STEP_MS / 1000),
			});
			return {
				secret: encoded,
				otpauthUri: `otpauth://totp/${PROJECT.name}:${encodeURIComponent(label)}?${params}`,
			};
		},

		confirm(code) {
			const k = key();
			return db.$client
				.transaction(() => {
					const r = row();
					if (r?.totpPendingEnc == null) {
						throw new NeoError("INVALID", "Start the setup first");
					}
					if (isOn()) {
						throw new NeoError(
							"CONFLICT",
							"Two-factor authentication is already on",
						);
					}
					const secret = Buffer.from(
						decrypt(k, r.totpPendingEnc, AAD_PENDING),
						"hex",
					);
					const t = now();
					const step = matchStep(secret, code, t);
					if (step === null) throw invalid();
					const codes = Array.from({ length: RECOVERY_CODES }, newRecoveryCode);
					db.update(owner)
						.set({
							totpSecretEnc: encrypt(k, secret.toString("hex"), AAD_ACTIVE),
							totpEnabledAt: t,
							totpPendingEnc: null,
							totpLastStep: step,
						})
						.run();
					db.delete(totpRecoveryCode).run();
					for (const c of codes) {
						db.insert(totpRecoveryCode)
							.values({
								id: randomUUID(),
								ownerId: r.id,
								codeHash: hashRecovery(c),
							})
							.run();
					}
					writeAudit(db, t, { actor: r.id, action: "totp.enabled" });
					return codes;
				})
				.immediate();
		},

		verify(raw, beforeSpending) {
			const r = row();
			if (r?.totpSecretEnc == null || r.totpEnabledAt == null) return false;
			const code = raw.trim().toLowerCase();
			if (/^\d{6}$/.test(code)) {
				const secret = Buffer.from(
					decrypt(key(), r.totpSecretEnc, AAD_ACTIVE),
					"hex",
				);
				const step = matchStep(secret, code, now());
				return step !== null && claimStep(step);
			}
			if (!isRecoveryCode(code) || !unusedRecoveryCode(code)) return false;
			beforeSpending?.();
			return spendRecoveryCode(code);
		},

		clear: (by = "panel") => void clearTotp(db, now(), by),
	};
}

/**
 * Turns TOTP off: the secret, the pending secret, the flag, the step and every recovery code, and with them the passkeys' "Ask for
 * the code" (`passkey.code-off`, audited with `by`). Returns false without an owner.
 */
export function clearTotp(
	db: Db,
	now: number,
	by: "panel" | "cli" = "panel",
): boolean {
	return db.$client.transaction(() => {
		clearCodeWithPasskeyFlag(db, now, by);
		const changed = db
			.update(owner)
			.set({
				totpSecretEnc: null,
				totpEnabledAt: null,
				totpPendingEnc: null,
				totpLastStep: null,
			})
			.run().changes;
		db.delete(totpRecoveryCode).run();
		return changed > 0;
	})();
}
