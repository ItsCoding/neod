import type { CDPSession, Page } from "@playwright/test";

/** A virtual authenticator of one page's browser context (Chromium's WebAuthn DevTools domain). */
export interface VirtualAuthenticator {
	cdp: CDPSession;
	authenticatorId: string;
}

/**
 * Adds a platform authenticator that keeps its passkeys, answers a tap at once and (`uv`) verifies the user, as Touch ID does.
 * It belongs to the page's browser; every page of a context shares the browser, so a second context needs its own.
 */
export async function addVirtualAuthenticator(
	page: Page,
	{ uv = true }: { uv?: boolean } = {},
): Promise<VirtualAuthenticator> {
	const cdp = await page.context().newCDPSession(page);
	await cdp.send("WebAuthn.enable");
	const { authenticatorId } = await cdp.send(
		"WebAuthn.addVirtualAuthenticator",
		{
			options: {
				protocol: "ctap2",
				transport: "internal",
				hasResidentKey: true,
				hasUserVerification: true,
				isUserVerified: uv,
				automaticPresenceSimulation: true,
			},
		},
	);
	return { cdp, authenticatorId };
}

/** What the next tap does about user verification: `false` is a wrong fingerprint (the browser still answers, unverified). */
export async function setUserVerified(
	handle: VirtualAuthenticator,
	value: boolean,
): Promise<void> {
	await handle.cdp.send("WebAuthn.setUserVerified", {
		authenticatorId: handle.authenticatorId,
		isUserVerified: value,
	});
}

/** Puts the passkeys of one authenticator on another: a passkey that syncs to a second device (iCloud Keychain). */
export async function copyCredentials(
	from: VirtualAuthenticator,
	to: VirtualAuthenticator,
): Promise<number> {
	const { credentials } = await from.cdp.send("WebAuthn.getCredentials", {
		authenticatorId: from.authenticatorId,
	});
	for (const credential of credentials) {
		await to.cdp.send("WebAuthn.addCredential", {
			authenticatorId: to.authenticatorId,
			credential,
		});
	}
	return credentials.length;
}

/** `false` holds every prompt open (nobody taps), so a page that asks by itself can be looked at before it signs in. */
export async function setTapping(
	handle: VirtualAuthenticator,
	value: boolean,
): Promise<void> {
	await handle.cdp.send("WebAuthn.setAutomaticPresenceSimulation", {
		authenticatorId: handle.authenticatorId,
		enabled: value,
	});
}
