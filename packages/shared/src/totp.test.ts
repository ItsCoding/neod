import { describe, expect, test } from "vitest";
import {
	LoginResult,
	LoginTotpInput,
	ReauthInput,
	TotpBeginResult,
	TotpConfirmInput,
	TotpConfirmResult,
	TotpDisableInput,
	TotpStatus,
} from "./totp.js";

describe("totp schemas", () => {
	test("status", () => {
		expect(
			TotpStatus.safeParse({ enabled: true, recoveryCodesRemaining: 10 })
				.success,
		).toBe(true);
		expect(
			TotpStatus.safeParse({ enabled: true, recoveryCodesRemaining: -1 })
				.success,
		).toBe(false);
	});

	test("begin result is base32 and an otpauth URI", () => {
		expect(
			TotpBeginResult.safeParse({
				secret: "JBSWY3DPEHPK3PXP",
				otpauthUri: "otpauth://totp/neo:owner?secret=JBSWY3DPEHPK3PXP",
			}).success,
		).toBe(true);
		expect(
			TotpBeginResult.safeParse({
				secret: "jbswy3dp",
				otpauthUri: "otpauth://totp/x",
			}).success,
		).toBe(false);
		expect(
			TotpBeginResult.safeParse({ secret: "JBSWY3DP", otpauthUri: "https://x" })
				.success,
		).toBe(false);
	});

	test.each(["12345", "1234567", "12345a", " 12345", "123456\n", ""])(
		"confirm and disable reject the code %j",
		(code) => {
			expect(TotpConfirmInput.safeParse({ code }).success).toBe(false);
			expect(TotpDisableInput.safeParse({ password: "pw", code }).success).toBe(
				false,
			);
		},
	);

	test("confirm and disable accept 6 digits", () => {
		expect(TotpConfirmInput.safeParse({ code: "012345" }).success).toBe(true);
		expect(
			TotpDisableInput.safeParse({ password: "pw", code: "012345" }).success,
		).toBe(true);
	});

	test("exactly 10 recovery codes", () => {
		const codes = (n: number) => ({
			recoveryCodes: Array.from({ length: n }, (_, i) => `code-${i}`),
		});
		expect(TotpConfirmResult.safeParse(codes(10)).success).toBe(true);
		expect(TotpConfirmResult.safeParse(codes(9)).success).toBe(false);
	});
});

describe("login", () => {
	test("both variants of the login result", () => {
		expect(LoginResult.safeParse({ csrfToken: "t" }).success).toBe(true);
		expect(
			LoginResult.safeParse({ totpRequired: true, challenge: "c" }).success,
		).toBe(true);
		expect(
			LoginResult.safeParse({ totpRequired: false, challenge: "c" }).success,
		).toBe(false);
		expect(LoginResult.safeParse({}).success).toBe(false);
	});

	test("loginTotp and reauth inputs", () => {
		expect(
			LoginTotpInput.safeParse({ challenge: "c", code: "123456" }).success,
		).toBe(true);
		expect(LoginTotpInput.safeParse({ challenge: "", code: "1" }).success).toBe(
			false,
		);
		expect(ReauthInput.safeParse({ password: "pw" }).success).toBe(true);
		expect(
			ReauthInput.safeParse({ password: "pw", code: "123456" }).success,
		).toBe(true);
		expect(ReauthInput.safeParse({ password: "" }).success).toBe(false);
		expect(ReauthInput.safeParse({ password: "x".repeat(1025) }).success).toBe(
			false,
		);
	});
});
