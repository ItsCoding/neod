import { PersonEmail, PersonShortName } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { appPerson } from "../db/schema.js";

// The headers that tell an app who signed in. Only the answer of neod's `/check` carries them, and Caddy copies them from a
// 2xx answer alone; what a visitor sends under these names is removed before (`gateway/identity-headers.ts`).
//
// A header value is printable ASCII. A display name may be anything, so it is written like this: control characters and line
// ends are dropped, the ends are trimmed, and then every byte of UTF-8 outside space to `~`, and `%` itself, becomes `%XX`.
// Percent-decoding gives the name back; a plain ASCII name without `%` arrives as it is.

/** The names Caddy copies, in this order. */
export const COPIED_HEADERS = [
	"Remote-User",
	"Remote-Email",
	"Remote-Name",
	"Remote-Groups",
] as const;

const DROPPED = /[\p{Cc}\u2028\u2029]/gu;
/** Half of a surrogate pair is no text and cannot be encoded. */
const HALF_PAIRS = /\p{Cs}/gu;
const PLAIN = /[^\u0020-\u0024\u0026-\u007e]/gu;

export function headerValue(text: string): string {
	return text
		.replace(HALF_PAIRS, "\ufffd")
		.replace(DROPPED, "")
		.trim()
		.replace(PLAIN, (c) =>
			[...Buffer.from(c, "utf8")]
				.map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`)
				.join(""),
		);
}

/** Null: there is nobody to name (not active, or a short name that is none), so the request is refused. */
export function identityHeaders(
	db: Db,
	personId: string,
): Record<string, string> | null {
	const person = db
		.select()
		.from(appPerson)
		.where(eq(appPerson.id, personId))
		.get();
	// only the owner signs in today: a guest would need a group of its own
	if (person?.state !== "active" || person.kind !== "owner") return null;
	const user = PersonShortName.safeParse(person.shortName);
	if (!user.success) return null;
	const email = PersonEmail.safeParse(person.email);
	return {
		"remote-user": user.data,
		...(email.success ? { "remote-email": headerValue(email.data) } : {}),
		"remote-name": headerValue(person.displayName) || user.data,
		"remote-groups": "owner",
	};
}
