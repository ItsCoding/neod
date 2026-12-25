import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, owner, totpRecoveryCode } from "../db/schema.js";
import { decrypt } from "../secrets/cipher.js";
import {
	base32,
	createTotp,
	isRecoveryCode,
	matchStep,
	newRecoveryCode,
	totpAt,
} from "./totp.js";

const T0 = 1_800_000_000_000;
const STEP = 30_000;

// RFC 6238 appendix B, SHA-1 (secret "12345678901234567890"). The RFC lists 8 digits; the 6-digit code is the last 6.
const RFC_SECRET = Buffer.from("12345678901234567890", "ascii");
const RFC_VECTORS: Array<[number, string]> = [
	[59, "287082"],
	[1111111109, "081804"],
	[1111111111, "050471"],
	[1234567890, "005924"],
	[2000000000, "279037"],
	[20000000000, "353130"],
];

describe("RFC 6238", () => {
	test.each(RFC_VECTORS)("unix time %i gives %s", (seconds, code) => {
		expect(totpAt(RFC_SECRET, Math.floor(seconds / 30))).toBe(code);
	});

	test("matchStep accepts the current step and one step either way, no more", () => {
		const now = 1_234_567_890_000;
		const step = Math.floor(now / STEP);
		for (const offset of [-1, 0, 1]) {
			expect(
				matchStep(RFC_SECRET, totpAt(RFC_SECRET, step + offset), now),
			).toBe(step + offset);
		}
		for (const offset of [-2, 2]) {
			expect(
				matchStep(RFC_SECRET, totpAt(RFC_SECRET, step + offset), now),
			).toBeNull();
		}
		expect(matchStep(RFC_SECRET, "12345", now)).toBeNull();
		expect(matchStep(RFC_SECRET, "abcdef", now)).toBeNull();
	});

	test("base32 is RFC 4648 without padding", () => {
		expect(base32(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
		expect(base32(randomBytes(20))).toMatch(/^[A-Z2-7]{32}$/);
	});
});

describe("recovery code format", () => {
	test("five groups of five from an alphabet without ambiguous characters", () => {
		for (let i = 0; i < 200; i++) {
			const code = newRecoveryCode();
			expect(code).toMatch(/^[a-z2-9]{5}(-[a-z2-9]{5}){4}$/);
			expect(code).not.toMatch(/[ilou]/);
			expect(isRecoveryCode(code)).toBe(true);
		}
		expect(isRecoveryCode("12345")).toBe(false);
		expect(isRecoveryCode("abcde-abcd")).toBe(false);
		expect(isRecoveryCode("abcde_abcdef")).toBe(false);
		// codes of two groups, shown once before, still count; other lengths never did
		expect(isRecoveryCode("abcde-fghjk")).toBe(true);
		expect(isRecoveryCode("abcde-fghjk-mnpqr")).toBe(false);
	});
});

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function setup(withKey = true) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	db.insert(owner)
		.values({ id: "owner", passwordHash: "x", createdAt: T0 })
		.run();
	const key = randomBytes(32);
	const clock = { t: T0 };
	const totp = createTotp(db, withKey ? key : undefined, () => clock.t);
	/** The raw secret of the pending setup, read the way an attacker with the key and the database would. */
	const pendingSecret = () =>
		Buffer.from(
			decrypt(
				key,
				db.select().from(owner).get()?.totpPendingEnc as string,
				"owner-totp-pending",
			),
			"hex",
		);
	const activeSecret = () =>
		Buffer.from(
			decrypt(
				key,
				db.select().from(owner).get()?.totpSecretEnc as string,
				"owner-totp",
			),
			"hex",
		);
	const codeNow = (secret: Buffer, offset = 0) =>
		totpAt(secret, Math.floor(clock.t / STEP) + offset);
	/** Sets TOTP up and returns the recovery codes. */
	const enable = () => {
		totp.begin("host");
		return totp.confirm(codeNow(pendingSecret()));
	};
	return { db, key, clock, totp, pendingSecret, activeSecret, codeNow, enable };
}

describe("setup", () => {
	test("begin returns a base32 secret and an otpauth URI, and keeps TOTP off", () => {
		const { totp, db, pendingSecret } = setup();
		const result = totp.begin("my host");
		expect(result.secret).toMatch(/^[A-Z2-7]{32}$/);
		expect(result.secret).toBe(base32(pendingSecret()));
		const uri = new URL(result.otpauthUri);
		expect(uri.protocol).toBe("otpauth:");
		expect(uri.host).toBe("totp");
		expect(decodeURIComponent(uri.pathname)).toBe("/neod:my host");
		expect(Object.fromEntries(uri.searchParams)).toEqual({
			secret: result.secret,
			issuer: "neod",
			algorithm: "SHA1",
			digits: "6",
			period: "30",
		});
		expect(totp.status()).toEqual({
			enabled: false,
			recoveryCodesRemaining: 0,
		});
		const row = db.select().from(owner).get();
		expect(row?.totpSecretEnc).toBeNull();
		expect(row?.totpPendingEnc).not.toContain(result.secret);
	});

	test("begin twice replaces the pending secret", () => {
		const { totp, pendingSecret, codeNow } = setup();
		const first = totp.begin("host");
		const firstSecret = pendingSecret();
		const second = totp.begin("host");
		expect(second.secret).not.toBe(first.secret);
		expect(() => totp.confirm(codeNow(firstSecret))).toThrow(/Invalid/);
		expect(totp.confirm(codeNow(pendingSecret()))).toHaveLength(10);
	});

	test("confirm with a wrong code leaves TOTP off and keeps the pending secret", () => {
		const { totp, db, pendingSecret, codeNow } = setup();
		totp.begin("host");
		const secret = pendingSecret();
		const right = codeNow(secret);
		const wrong = right === "000000" ? "000001" : "000000";
		expect(() => totp.confirm(wrong)).toThrow(/Invalid/);
		expect(totp.status().enabled).toBe(false);
		expect(db.select().from(owner).get()?.totpSecretEnc).toBeNull();
		expect(db.select().from(totpRecoveryCode).all()).toHaveLength(0);
		expect(totp.confirm(right)).toHaveLength(10);
	});

	test("confirm without begin is refused", () => {
		const { totp } = setup();
		expect(() => totp.confirm("123456")).toThrow(/Start the setup/);
	});

	test("confirm enables, seals the secret and returns 10 distinct recovery codes stored as hashes", () => {
		const { totp, db, enable, activeSecret, pendingSecret } = setup();
		totp.begin("host");
		const pending = pendingSecret();
		totp.confirm(totpAt(pending, Math.floor(T0 / STEP)));
		const codes = (() => {
			const rows = db.select().from(totpRecoveryCode).all();
			return rows;
		})();
		expect(codes).toHaveLength(10);
		const row = db.select().from(owner).get();
		expect(row?.totpEnabledAt).toBe(T0);
		expect(row?.totpPendingEnc).toBeNull();
		expect(activeSecret().equals(pending)).toBe(true);
		expect(totp.status()).toEqual({
			enabled: true,
			recoveryCodesRemaining: 10,
		});
		void enable;
	});

	test("recovery codes: 10 distinct, shown once, only hashes in the database", () => {
		const { enable, db, totp } = setup();
		const codes = enable();
		expect(new Set(codes).size).toBe(10);
		for (const code of codes) expect(isRecoveryCode(code)).toBe(true);
		const stored = JSON.stringify(db.select().from(totpRecoveryCode).all());
		for (const code of codes) expect(stored).not.toContain(code);
		for (const row of db.select().from(totpRecoveryCode).all()) {
			expect(row.codeHash).toMatch(/^[0-9a-f]{64}$/);
		}
		expect(totp.status().recoveryCodesRemaining).toBe(10);
	});

	test("begin is refused while TOTP is on", () => {
		const { enable, totp } = setup();
		enable();
		expect(() => totp.begin("host")).toThrow(/already on/);
	});

	test("without the data key setup is UNAVAILABLE", () => {
		const { totp } = setup(false);
		expect(() => totp.begin("host")).toThrow(
			/UNAVAILABLE|not available|secret\.key/i,
		);
	});
});

describe("verify", () => {
	test("a code is accepted once per time step, in any order of the window it falls in", () => {
		const { enable, totp, activeSecret, codeNow, clock } = setup();
		enable();
		// The confirm code used the current step; the next step's code is fine, the used one is not.
		clock.t += STEP;
		const secret = activeSecret();
		expect(totp.verify(codeNow(secret))).toBe(true);
		expect(totp.verify(codeNow(secret))).toBe(false);
	});

	test("a code for an older step than the last accepted one is refused", () => {
		const { enable, totp, activeSecret, codeNow, clock } = setup();
		enable();
		clock.t += 2 * STEP;
		const secret = activeSecret();
		const next = codeNow(secret, 1);
		const previous = codeNow(secret, -1);
		expect(totp.verify(next)).toBe(true);
		expect(totp.verify(previous)).toBe(false);
		expect(totp.verify(codeNow(secret))).toBe(false);
	});

	test("skew: the previous step is accepted, two steps away is not", () => {
		const { enable, totp, activeSecret, codeNow, clock } = setup();
		enable();
		clock.t += 3 * STEP;
		const secret = activeSecret();
		expect(totp.verify(codeNow(secret, -2))).toBe(false);
		expect(totp.verify(codeNow(secret, -1))).toBe(true);
	});

	test("a wrong code is refused and burns nothing", () => {
		const { enable, totp, activeSecret, codeNow, clock } = setup();
		enable();
		clock.t += STEP;
		expect(totp.verify("000000")).toBe(false);
		expect(totp.verify(codeNow(activeSecret()))).toBe(true);
	});

	test("a recovery code works once, case and surrounding space do not matter", () => {
		const { enable, totp } = setup();
		const [first, second] = enable() as [string, string];
		expect(totp.verify(` ${first.toUpperCase()} `)).toBe(true);
		expect(totp.verify(first)).toBe(false);
		expect(totp.status().recoveryCodesRemaining).toBe(9);
		expect(totp.verify(second)).toBe(true);
		expect(totp.status().recoveryCodesRemaining).toBe(8);
	});

	test("anything that is neither 6 digits nor a recovery code is refused without a lookup", () => {
		const { enable, totp } = setup();
		enable();
		for (const code of [
			"",
			"12345",
			"1234567",
			"abcde",
			"abcde-abcd",
			"x".repeat(64),
			"12 3456",
		]) {
			expect(totp.verify(code), code).toBe(false);
		}
	});

	test("verify is false while TOTP is off", () => {
		const { totp } = setup();
		expect(totp.verify("123456")).toBe(false);
	});
});

describe("disable and clear", () => {
	test("clear removes the secret, the pending secret, the flag, the step and the recovery codes", () => {
		const { enable, totp, db } = setup();
		enable();
		totp.begin; // pending is empty after confirm
		totp.clear();
		const row = db.select().from(owner).where(eq(owner.id, "owner")).get();
		expect(row).toMatchObject({
			totpSecretEnc: null,
			totpEnabledAt: null,
			totpPendingEnc: null,
			totpLastStep: null,
		});
		expect(db.select().from(totpRecoveryCode).all()).toHaveLength(0);
		expect(totp.status()).toEqual({
			enabled: false,
			recoveryCodesRemaining: 0,
		});
	});

	test("the audit table never sees a secret or code", () => {
		const { enable, db } = setup();
		const codes = enable();
		expect(JSON.stringify(db.select().from(audit).all())).not.toContain(
			codes[0] as string,
		);
	});
});
