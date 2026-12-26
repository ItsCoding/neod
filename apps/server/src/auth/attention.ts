/**
 * What happened to the owner's sign-in in the last 24 hours, for the list of things that need a look: a new device, sign-in
 * made to wait, a changed second factor or passkey, a new passkey for outside. No address is named; the audit log has them.
 */
import {
	type AttentionItem,
	BROWSER_NETWORK,
	type BrowserRequest,
} from "@neo/shared";
import { and, asc, gt, inArray, lte } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { audit, loginDevice } from "../db/schema.js";

const DAY_MS = 24 * 3_600_000;
const NAMES_SHOWN = 5;
const HREF = "/settings/sign-in";

/** The audit actions that are news, and what each says. */
const CHANGES: Record<string, string> = {
	"totp.enabled": "two-factor was turned on",
	"totp.disabled": "two-factor was turned off",
	"disable-2fa": "two-factor was turned off",
	"passkey.added": "a passkey was added",
	"passkey.removed": "a passkey was removed",
	"password.changed": "the password was changed",
};
const SLOWED = "login.slowed";
const OUTSIDE = "signin.passkey.added";

const item = (
	id: string,
	title: string,
	detail: string,
	href = HREF,
): AttentionItem => ({
	id,
	level: "warn",
	title,
	detail,
	href,
});

/**
 * Browsers that wait for the owner's approval. Only for a panel session of an approved browser (`routers/attention.ts`):
 * neither the Assistant nor an API token learns that somebody waits. Never the code. The link opens the popup that answers.
 */
export function waitingBrowserItems(
	waiting: readonly BrowserRequest[],
	canApprove: boolean,
): AttentionItem[] {
	const [first] = waiting;
	if (!first) return [];
	const next = canApprove
		? "Approve it only if you can see its screen yourself."
		: "You cannot approve it from this network, but you can refuse it here.";
	return [
		item(
			"signin-browser-waiting",
			waiting.length === 1
				? "A new browser is waiting"
				: `${waiting.length} browsers are waiting`,
			`${waiting.map((w) => `${w.browser}, ${BROWSER_NETWORK[w.network]}`).join("; ")}. ${next}`,
			`/?approve=${first.id}`,
		),
	];
}

export function signInEvents(db: Db, now: number): AttentionItem[] {
	const since = now - DAY_MS;
	const happened = new Set(
		db
			.selectDistinct({ action: audit.action })
			.from(audit)
			.where(
				and(
					gt(audit.ts, since),
					lte(audit.ts, now),
					inArray(audit.action, [...Object.keys(CHANGES), SLOWED, OUTSIDE]),
				),
			)
			.all()
			.map((row) => row.action),
	);
	const items: AttentionItem[] = [];

	// the first device of all is the one neod was set up with
	const [, ...later] = db
		.select({ name: loginDevice.name, approvedAt: loginDevice.approvedAt })
		.from(loginDevice)
		.orderBy(asc(loginDevice.createdAt))
		.all();
	const fresh = later.filter(
		(d) => d.approvedAt > since && d.approvedAt <= now,
	);
	if (fresh.length > 0) {
		const names = fresh.slice(-NAMES_SHOWN).map((d) => d.name);
		items.push(
			item(
				"signin-new-device",
				fresh.length === 1
					? "A new device was approved"
					: `${fresh.length} new devices were approved`,
				`${names.join(", ")}. If that was not you, revoke it in Settings > Sign-in security and change your password.`,
			),
		);
	}
	if (happened.has(SLOWED))
		items.push(
			item(
				"signin-slowed",
				"Sign-in had to wait after wrong tries",
				"Somebody gave wrong passwords or codes several times in the last 24 hours. If that was not you, see who can reach this address and keep two-factor on.",
			),
		);
	const changed = [
		...new Set(
			Object.entries(CHANGES)
				.filter(([action]) => happened.has(action))
				.map(([, text]) => text),
		),
	];
	if (changed.length > 0)
		items.push(
			item(
				"signin-factor-changed",
				"The second factor or a passkey changed",
				`In the last 24 hours ${changed.join(", ")}. If that was not you, change your password and look at Settings > Sign-in security.`,
			),
		);
	if (happened.has(OUTSIDE))
		items.push(
			item(
				"signin-outside-passkey",
				"A passkey for signing in from outside was added",
				"If that was not you, remove it in Settings > Sign-in from outside, or run sudo neo reset-password on the host, which removes them all.",
				"/settings/sign-in-outside",
			),
		);
	return items;
}
