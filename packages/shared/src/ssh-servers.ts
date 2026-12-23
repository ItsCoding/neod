import { z } from "zod";

// Saved ssh servers (design 2026-12-23).

/**
 * Why a saved password did not sign in (D5b): `password` wrong, `otp` the server asked for a one-time code, `change` it asked
 * to change the password, `other` another question, `not-offered` it took no password at all. neod does not try such a
 * password again until the owner acts.
 */
export const PasswordRefusal = z.enum([
	"password",
	"otp",
	"change",
	"other",
	"not-offered",
]);
export type PasswordRefusal = z.infer<typeof PasswordRefusal>;
