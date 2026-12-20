import { z } from "zod";

export const Password = z.string().min(1).max(1024);

/** The 6 digits of an authenticator app. */
export const TotpCode = z.string().regex(/^\d{6}$/);

/** A 6-digit code or a recovery code; the server decides which (recovery codes have no fixed format in the contract). */
export const TotpOrRecoveryCode = z.string().min(1).max(64);

export const TotpStatus = z.object({
	enabled: z.boolean(),
	recoveryCodesRemaining: z.number().int().nonnegative(),
});
export type TotpStatus = z.infer<typeof TotpStatus>;

/** A secret that is pending until `totp.confirm` accepts a code. */
export const TotpBeginResult = z.object({
	secret: z.string().regex(/^[A-Z2-7]+$/),
	otpauthUri: z.string().startsWith("otpauth://totp/"),
});
export type TotpBeginResult = z.infer<typeof TotpBeginResult>;

export const TotpConfirmInput = z.object({ code: TotpCode });
export type TotpConfirmInput = z.infer<typeof TotpConfirmInput>;

/** Shown once. */
export const TotpConfirmResult = z.object({
	recoveryCodes: z.array(z.string().min(1)).length(10),
});
export type TotpConfirmResult = z.infer<typeof TotpConfirmResult>;

/**
 * Turning 2FA off. Where password sign-in is allowed: the password and a current app code (the server answers INVALID without
 * them). Where it is switched off (passwordless, or the network is Passkey only) the call carries neither: it needs one passkey
 * confirmation, the one every critical call takes there.
 */
export const TotpDisableInput = z.object({
	password: Password.optional(),
	code: TotpCode.optional(),
});
export type TotpDisableInput = z.infer<typeof TotpDisableInput>;

// auth

export const CsrfTokenResult = z.object({ csrfToken: z.string().min(1) });
export type CsrfTokenResult = z.infer<typeof CsrfTokenResult>;

/** Output of `auth.login`: a session, or the challenge for step two (no session yet). */
export const LoginResult = z.union([
	CsrfTokenResult,
	z.object({ totpRequired: z.literal(true), challenge: z.string().min(1) }),
]);
export type LoginResult = z.infer<typeof LoginResult>;

export const LoginTotpInput = z.object({
	challenge: z.string().min(1).max(256),
	code: TotpOrRecoveryCode,
});
export type LoginTotpInput = z.infer<typeof LoginTotpInput>;

/** `code` is required exactly when TOTP is enabled. */
export const ReauthInput = z.object({
	password: Password,
	code: TotpOrRecoveryCode.optional(),
});
export type ReauthInput = z.infer<typeof ReauthInput>;
