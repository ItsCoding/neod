// The words and the small rules of Settings, "Sign-in from outside", as the approved screens have them.

import type { CfMethodStatus, FeatureId } from "@neo/shared";
import { firstName } from "../guests/model";

export const OUTSIDE_PATH = "/settings/sign-in-outside";
export const OUTSIDE_TITLE = "Sign-in from outside";

export const OUTSIDE_SUB =
	"One page on the Internet where you and your guests sign in with a passkey. Cloudflare and your apps can use it. Nothing else of neod can be reached there.";

/** What taking somebody off does and does not end; the guest's page says it too. */
export const STILL_THERE =
	"Somebody who is already signed in at Cloudflare or in the app stays signed in there until that ends. End it there too (Cloudflare: Zero Trust, Users, Revoke).";

/** What Cloudflare's login method needs beyond the values to copy. */
export const CLOUDFLARE_FORM =
	"In Cloudflare, switch PKCE on (it is off at first). Put groups under OIDC Claims, not OIDC Scopes, one field per claim.";

/**
 * The login method neod may still remove: one it made, and not one that is another app's now or in another account. It
 * goes or stays with the app and with the sign-in page, so those ask.
 */
export const removable = (method: CfMethodStatus | null | undefined) =>
	method?.byNeod &&
	method.state !== "not-ours" &&
	method.state !== "other-account"
		? method
		: undefined;

/** Said before neod writes the login method: what somebody added at Cloudflare does not survive it. Names only. */
export const dropsAdded = (added: string[]) =>
	`This drops what was added there: ${added.join(", ")}.`;

/** Said where neod holds back after a restore or on another server, at the box that lets it act. */
export const HELD_WARNING =
	"neod holds back: another neod may be using this login method. It stops working there.";

export const STOPS_NEW =
	"Switching a guest off, or taking an app away, stops new sign-ins at once.";

export const WAITING =
	"neod was restored. Look through your passkeys for outside, remove any you do not know, then confirm the rest.";

export const outsideOn = (features: readonly FeatureId[]) =>
	features.includes("app-login") &&
	features.includes("app-login.provider") &&
	features.includes("gateway");

/** "Only you", or "You and Robin, Kim". */
export function whoMayUse(
	people: readonly string[],
	guests: ReadonlyArray<{ id: string; displayName: string }>,
): string {
	const names = guests
		.filter((guest) => people.includes(guest.id))
		.map((guest) => firstName(guest.displayName));
	return names.length === 0 ? "Only you" : `You and ${names.join(", ")}`;
}

/** The redirect addresses of a new app: one a line. */
export const lines = (text: string) =>
	text
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
