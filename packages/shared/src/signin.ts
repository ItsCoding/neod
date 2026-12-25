// Sign-in per network, known devices and the power button (docs/superpowers/specs/2026-12-12-sign-in-per-network-design.md).
// The sentences both sides show verbatim, and the shapes of the sign-in answers.
import { NETWORK_TEXT, type Network } from "./access.js";

/** Refused before the password: sign-in is off for the network the request comes from. */
export const SIGNIN_OFF = (network: Network): string =>
	`Signing in from ${NETWORK_TEXT[network]} is switched off.`;

/** Refused before the password: off the LAN, a password alone is not enough. */
export const NEED_2FA = "Set up two-factor authentication on your LAN first.";

/** Refused before the password: this browser has no known-device cookie and the network takes no new devices. */
export const DEVICE_UNKNOWN =
	"This device is not known. Sign in on your LAN once.";

/** The session belongs to another network than the request comes from. */
export const OTHER_NETWORK = (network: Network): string =>
	`Sign in again: you are on ${NETWORK_TEXT[network]} now.`;

export const PRESS_BUTTON = "Press the host's power button briefly.";
export const RUN_CLI =
	"Run this command on the host, with the code of this page.";
/** Under the button: a press approves nothing while a second device has asked. */
export const BUTTON_QUIET =
	"If a press does nothing, another device asked too: use the command.";
export const APPROVAL_BUSY =
	"Another device is waiting for approval. Try again in two minutes.";
export const APPROVAL_TIMEOUT = "The approval timed out. Sign in again.";

/** A critical call (set up 2FA, save the access policy, create an API token) needs the password and a code first. */
export const CONFIRM_MESSAGE = "Confirm with your password and code.";

export const TOKEN_NEEDS_SESSION = "Sign in to neod to use this token.";
export const CODE_LEVEL_GONE =
	"Full + 2FA code is gone: sign-in now asks for 2FA.";
export const NO_POWER_BUTTON =
	"No power button found. Approve new devices with sudo neo device approve <code>, with the code the waiting page shows.";

/** What `auth.login` and `auth.loginTotp` answer. */
export type LoginAnswer =
	| { kind: "session" }
	| { kind: "code"; challenge: string }
	| {
			kind: "approval";
			challenge: string;
			via: "button" | "cli";
			/** Shown on the waiting page: `neo device approve <code>` approves this device and no other. */
			code: string;
			/** Epoch ms at which the waiting approval ends. */
			expiresAt: number;
	  };

export type ApprovalState = "waiting" | "approved" | "expired";

/** A known device as Settings and `neo device list` show it. Times are epoch ms. */
export interface DeviceView {
	id: string;
	name: string;
	createdAt: number;
	approvedAt: number;
	approvedVia: "button" | "cli";
	lastSeenAt: number | null;
	lastNetwork: Network | null;
	revokedAt: number | null;
}
