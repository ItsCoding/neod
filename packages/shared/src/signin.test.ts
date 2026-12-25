import { describe, expect, it } from "vitest";
import {
	APPROVAL_BUSY,
	APPROVAL_TIMEOUT,
	BUTTON_QUIET,
	CODE_LEVEL_GONE,
	CONFIRM_MESSAGE,
	DEVICE_UNKNOWN,
	NEED_2FA,
	NO_POWER_BUTTON,
	OTHER_NETWORK,
	PRESS_BUTTON,
	RUN_CLI,
	SIGNIN_OFF,
	TOKEN_NEEDS_SESSION,
} from "./signin.js";

describe("the sign-in sentences", () => {
	it("are verbatim", () => {
		expect(SIGNIN_OFF("internet")).toBe(
			"Signing in from the Internet is switched off.",
		);
		expect(SIGNIN_OFF("tailscale")).toBe(
			"Signing in from Tailscale is switched off.",
		);
		expect(OTHER_NETWORK("tailscale")).toBe(
			"Sign in again: you are on Tailscale now.",
		);
		expect(OTHER_NETWORK("lan")).toBe(
			"Sign in again: you are on your LAN now.",
		);
		expect(NEED_2FA).toBe(
			"Set up two-factor authentication on your LAN first.",
		);
		expect(DEVICE_UNKNOWN).toBe(
			"This device is not known. Sign in on your LAN once.",
		);
		expect(PRESS_BUTTON).toBe("Press the host's power button briefly.");
		expect(RUN_CLI).toBe(
			"Run this command on the host, with the code of this page.",
		);
		expect(BUTTON_QUIET).toBe(
			"If a press does nothing, another device asked too: use the command.",
		);
		expect(APPROVAL_BUSY).toBe(
			"Another browser is waiting for approval. Try again in a few minutes.",
		);
		expect(APPROVAL_TIMEOUT).toBe("The approval timed out. Sign in again.");
		expect(CONFIRM_MESSAGE).toBe("Confirm with your password and code.");
		expect(TOKEN_NEEDS_SESSION).toBe("Sign in to neod to use this token.");
		expect(CODE_LEVEL_GONE).toBe(
			"Full + 2FA code is gone: sign-in now asks for 2FA.",
		);
		expect(NO_POWER_BUTTON).toBe(
			"No power button found. Approve new devices with sudo neo device approve <code>, with the code the waiting page shows.",
		);
	});
});
