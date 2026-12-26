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
	"Another browser is waiting for approval. Try again in a few minutes.";
/** One address started to wait too often within a minute. */
export const APPROVAL_TOO_SOON = "Try again in a minute.";

/** Approving, refusing and what goes with them: only a browser the owner approved, in the panel itself. */
export const NOT_APPROVED_BROWSER =
	"Only an approved browser of yours can do this.";
export const APPROVE_NOT_HERE =
	"Approving works on your home network and on Tailscale. From here you can only refuse.";
export const TOO_MANY_WRONG_CODES =
	"Too many wrong codes. Try again in an hour, or use the command on the server.";

/** The network of a new browser, in the middle of a sentence. */
export const BROWSER_NETWORK: Record<Network, string> = {
	lan: "home network",
	tailscale: "Tailscale",
	internet: "internet",
};

/** The same where it stands by itself: "Home network". */
export const browserNetworkName = (network: Network): string => {
	const words = BROWSER_NETWORK[network];
	return words.charAt(0).toUpperCase() + words.slice(1);
};

/** The panel cannot change a password that signs nobody in where the session is (passwordless, or Passkey only there). */
export const PASSWORD_CHANGE_PASSKEY =
	"The password is switched off here. To set a new one, run sudo neo reset-password --keep-devices on the server.";
export const PASSWORD_UNCHANGED =
	"The new password has to differ from the current one.";
export const NEW_PASSWORDS_DIFFER = "The two new passwords are not the same.";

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
			/** The owner's approved devices may approve it too. It says nothing about whether one was reached. */
			devices: boolean;
	  };

/** `waiting-several`: another browser asked too, so the power button approves neither. */
export type ApprovalState =
	| "waiting"
	| "waiting-several"
	| "approved"
	| "refused"
	| "too-many"
	| "expired";

/** A known device as Settings and `neo device list` show it. Times are epoch ms. */
export interface DeviceView {
	id: string;
	name: string;
	createdAt: number;
	approvedAt: number;
	approvedVia: "button" | "cli" | "device";
	/** The name of the device that approved it, when a device did. */
	approvedBy?: string;
	lastSeenAt: number | null;
	lastNetwork: Network | null;
	revokedAt: number | null;
}
