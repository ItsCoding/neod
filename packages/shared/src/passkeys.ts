// Passkeys (WebAuthn): docs/superpowers/specs/2026-12-13-passkeys-design.md. The sentences both sides show verbatim (section 13),
// the constants, the shapes of the settings API and the zod schemas that bound a ceremony's input before the library sees it.
import { z } from "zod";
import { NETWORK_LABELS, NETWORK_TEXT, type Network } from "./access.js";

export const MAX_PASSKEYS = 20;
export const PASSKEY_NAME_MAX = 60;
/** The browser's prompt (`timeout` of the options). */
export const PASSKEY_TIMEOUT_MS = 60_000;
/** How long the server keeps the challenge of a ceremony: the prompt plus a slow tap and the round trip. */
export const PASSKEY_CHALLENGE_MS = 120_000;

// ---- sentences (spec section 13, verbatim) ----

export const PASSKEY_ONLY = (network: Network): string =>
	`Signing in from ${NETWORK_TEXT[network]} needs a passkey.`;
export const PASSKEY_RECOVERY =
	"Lost your passkey? Sign in on your LAN with your password and code.";
export const PASSKEY_ONLY_CONFIRM = (network: Network): string =>
	`Confirm with a passkey: ${NETWORK_TEXT[network]} takes passkeys only.`;
export const PASSWORDLESS_ON =
	"Password and code are switched off. Sign in with a passkey.";
export const PASSWORDLESS_RECOVERY =
	"Lost your passkeys? Run sudo neo passkey only-off on the host, then sign in with your password and code.";
export const PASSWORDLESS_CONFIRM =
	"Confirm with a passkey: password and code are switched off.";
export const PASSWORDLESS_HELP =
	"Password and code stop working everywhere, your LAN included: you sign in and confirm with a passkey only. If you lose every passkey, the only way back is sudo neo passkey only-off on the host (over SSH or at its own screen). If no passkey works here any more (you removed the last one, or the domain changed), password and code work again by themselves.";
export const PASSWORDLESS_NEEDS_PASSKEY =
	"Add a passkey that works here first.";
export const PASSWORDLESS_OVERRIDES =
	"Password and code are switched off for your account: every network signs in with a passkey.";
export const CODE_WITH_PASSKEY_HELP =
	"A passkey sign-in, and confirming with a passkey, also ask for your two-factor code.";
export const CODE_WITH_PASSKEY_NEEDS_2FA =
	"Set up two-factor authentication first.";
export const CODE_WITH_PASSKEY_GOES =
	"Passkeys will stop asking for a code as well.";
export const CODE_WITH_PASSKEY_OFF =
	"Two-factor authentication is off, so passkeys no longer ask for a code.";
export const CONFIRM_WITH_PASSKEY = "Use a passkey, or your password and code.";
export const CONFIRM_CODE_NEEDED =
	"Enter your two-factor code with the passkey.";
export const NO_PASSKEY_HERE =
	"No passkey works here. Sign in with your password and code.";
export const PASSKEY_WRONG_ADDRESS =
	"Passkeys work only at the panel's https address.";
export const PASSKEYS_NEED_NAME =
	"Passkeys work once the panel has its https name (Names and certificate).";
export const PASSKEY_LIMIT = "You have 20 passkeys. Remove one first.";
export const PASSKEY_EXISTS = "This passkey is added already.";
export const PASSKEY_FAILED =
	"That passkey did not work. Try again or use your password and code.";
export const PASSKEY_CANCELLED = "The passkey prompt was closed.";
export const PASSKEY_NO_BROWSER_SUPPORT = "This browser cannot use passkeys.";
export const PASSKEY_OTHER_DOMAIN = (rpId: string): string =>
	`Made for ${rpId}: it does not work at this address.`;
export const PASSKEY_COUNTER_ALERT =
	"This passkey may have been copied: its counter went backwards. Remove it unless you know why.";
export const PASSKEY_ONLY_SUGGESTED = "Suggested: Passkey only.";
export const PASSKEY_ONLY_NEEDS_PASSKEY =
	"Add a passkey first (Settings › Sign-in security).";
export const PASSKEY_ONLY_INACTIVE = (rpId: string): string =>
	`Passkey only is not in force: no passkey works for ${rpId}.`;
export const LAN_KEEPS_PASSWORD =
	"The LAN always takes your password and code, unless you switch them off for your account.";

/** "Tailscale", "Tailscale and Internet", "LAN, Tailscale and Internet". */
const joinLabels = (networks: readonly Network[]): string => {
	const labels = networks.map((n) => NETWORK_LABELS[n]);
	if (labels.length <= 1) return labels.join("");
	return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
};

/** The warning of removing the last passkey that works: where password and code come back (`"all"` = passwordless was in force). */
export const PASSKEY_LAST_WARNING = (back: Network[] | "all"): string =>
	`This is your last passkey that works. Password and code will work again ${back === "all" ? "everywhere" : `on ${joinLabels(back)}`}.`;

// ---- shapes ----

/** A passkey as the panel and `neo passkey list` show it. Times are epoch ms. */
export interface PasskeyView {
	id: string;
	name: string;
	createdAt: number;
	lastUsedAt: number | null;
	lastUsedNetwork: Network | null;
	deviceType: "singleDevice" | "multiDevice";
	backedUp: boolean;
	/** The RP ID (base domain) it was made for. */
	rpId: string;
	/** `rpId` is the current RP ID: only such a passkey is offered and accepted. */
	works: boolean;
	/** Set when the signature counter went backwards (it may have been copied). */
	counterAlertAt: number | null;
}

/** What `auth.status` says before sign-in (spec 3.4). */
export interface PasskeyStatus {
	rpId: string | null;
	/** At least one passkey works for the current RP ID. */
	usable: boolean;
	/** Password + code is off on the request's network (passwordless, or the network's own "Passkey only"). */
	passwordOff: boolean;
	passwordless: boolean;
	/** A code follows the passkey ("Ask for the code with a passkey" in force). */
	withCode: boolean;
}

export const PasskeyAccount = z
	.object({ passwordless: z.boolean(), codeWithPasskey: z.boolean() })
	.strict();
export type PasskeyAccount = z.infer<typeof PasskeyAccount>;

/**
 * What `passkeys.setAccount` takes: only the flag(s) to change. The server merges them with the stored row, so a tab with old data
 * cannot write back a flag it did not touch (an old tab must not switch passwordless on again).
 */
export const PasskeyAccountPatch = z
	.object({
		passwordless: z.boolean().optional(),
		codeWithPasskey: z.boolean().optional(),
	})
	.strict()
	.refine(
		(v) => v.passwordless !== undefined || v.codeWithPasskey !== undefined,
		{
			message: "Name the setting to change.",
		},
	);
export type PasskeyAccountPatch = z.infer<typeof PasskeyAccountPatch>;

// ---- input of the ceremonies ----

/**
 * What a passkey name may not hold: the C0 and C1 control characters (a terminal may act on C1 ones), the line and paragraph
 * separators, and the bidi marks, embeddings, overrides and isolates (they make a name read differently from what it is).
 */
const UNSAFE_NAME_RANGES: ReadonlyArray<readonly [number, number]> = [
	[0x00, 0x1f], // C0 controls, tab and newline included
	[0x7f, 0x9f], // DEL and the C1 controls
	[0x61c, 0x61c], // Arabic letter mark
	[0x200e, 0x200f], // left-to-right and right-to-left marks
	[0x2028, 0x2029], // line and paragraph separators
	[0x202a, 0x202e], // bidi embeddings and overrides
	[0x2066, 0x2069], // bidi isolates
];
const isUnsafeNameChar = (codePoint: number) =>
	UNSAFE_NAME_RANGES.some(([from, to]) => codePoint >= from && codePoint <= to);

/** Whether `text` holds a character a passkey name may not have. */
export const hasUnsafeNameChar = (text: string): boolean =>
	Array.from(text).some((c) => isUnsafeNameChar(c.codePointAt(0) as number));

/** `text` with each such character written as `\u{hex}`: safe to print on a terminal as one field. */
export const escapeUnsafeNameChars = (text: string): string =>
	Array.from(text)
		.map((c) => {
			const code = c.codePointAt(0) as number;
			return isUnsafeNameChar(code) ? `\\u{${code.toString(16)}}` : c;
		})
		.join("");

/** 1 to 60 characters once trimmed, no control or bidi characters. */
export const PasskeyName = z
	.string()
	.trim()
	.min(1)
	.max(PASSKEY_NAME_MAX)
	.refine((name) => !hasUnsafeNameChar(name));

/** A challenge of the library (32 random bytes, base64url). */
export const PasskeyChallenge = z
	.string()
	.min(16)
	.max(128)
	.regex(/^[A-Za-z0-9_-]+$/);

const b64 = (max: number) =>
	z
		.string()
		.min(1)
		.max(max)
		.regex(/^[A-Za-z0-9_-]+$/);

export const PASSKEY_TRANSPORTS = [
	"ble",
	"cable",
	"hybrid",
	"internal",
	"nfc",
	"smart-card",
	"usb",
] as const;

/** No required keys (spec section 12), but bounded: at most 16 keys of 64 characters and 4096 characters of JSON. */
const ClientExtensionResults = z
	.record(z.string().max(64), z.unknown())
	.refine((value) => Object.keys(value).length <= 16)
	.refine((value) => JSON.stringify(value).length <= 4096);
const Attachment = z.enum(["cross-platform", "platform"]);

/** `RegistrationResponseJSON` of the library, with the size bounds of spec section 12. */
export const PasskeyRegistrationResponse = z.object({
	id: b64(1400),
	rawId: b64(1400),
	type: z.literal("public-key"),
	authenticatorAttachment: Attachment.optional(),
	clientExtensionResults: ClientExtensionResults,
	response: z.object({
		clientDataJSON: b64(4096),
		attestationObject: b64(16384),
		authenticatorData: b64(4096).optional(),
		transports: z.array(z.enum(PASSKEY_TRANSPORTS)).max(8).optional(),
		publicKeyAlgorithm: z.number().int().optional(),
		publicKey: b64(4096).optional(),
	}),
});
export type PasskeyRegistrationResponse = z.infer<
	typeof PasskeyRegistrationResponse
>;

/** `AuthenticationResponseJSON` of the library, with the size bounds of spec section 12. */
export const PasskeyAuthenticationResponse = z.object({
	id: b64(1400),
	rawId: b64(1400),
	type: z.literal("public-key"),
	authenticatorAttachment: Attachment.optional(),
	clientExtensionResults: ClientExtensionResults,
	response: z.object({
		clientDataJSON: b64(4096),
		authenticatorData: b64(4096),
		signature: b64(1024),
		// An authenticator may send an empty handle.
		userHandle: z
			.string()
			.max(128)
			.regex(/^[A-Za-z0-9_-]*$/)
			.optional(),
	}),
});
export type PasskeyAuthenticationResponse = z.infer<
	typeof PasskeyAuthenticationResponse
>;
