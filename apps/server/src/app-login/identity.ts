import { PersonEmail, PersonShortName } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { appPerson } from "../db/schema.js";
import type { GrantHolder } from "../desktop/grant-store.js";

// The headers that tell an app who signed in, and the pass beside them. Only the answer of neod's `/check` carries them, and Caddy copies them from a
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
	// the signed pass (`pass.ts`)
	"X-Neo-Jwt-Assertion",
] as const;

/** At a public address the check also answers Cloudflare's two headers: the app gets them as neod read them. */
export const PUBLIC_COPIED_HEADERS: readonly string[] = [
	...COPIED_HEADERS,
	"Cf-Access-Jwt-Assertion",
	"Cf-Access-Authenticated-User-Email",
];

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

/** Who signed in, as an app is told: in the headers and in the signed pass. */
export interface PassPerson {
	id: string;
	shortName: string;
	email: string | null;
	/** The display name as written, else the short name. */
	name: string;
	groups: string[];
	/** Set when only Cloudflare Access checked who this is (a public address). */
	via?: "cloudflare";
}

/**
 * Null: there is nobody to name (not active, not of the kind that signed in, or a short name that is none). The kind is
 * said by whoever holds the grant, and it gives the group: a guest is never told to an app as the owner.
 */
export function personOf(
	db: Db,
	personId: string,
	as: GrantHolder = "owner",
): PassPerson | null {
	const person = db
		.select()
		.from(appPerson)
		.where(eq(appPerson.id, personId))
		.get();
	// the Assistant acts as the owner, and the app is told that it is the Assistant
	const kind = as === "assistant" ? "owner" : as;
	if (person?.state !== "active" || person.kind !== kind) return null;
	const user = PersonShortName.safeParse(person.shortName);
	if (!user.success) return null;
	const email = PersonEmail.safeParse(person.email);
	return {
		id: person.id,
		shortName: user.data,
		email: email.success ? email.data : null,
		name: person.displayName.trim() ? person.displayName : user.data,
		groups: as === "assistant" ? ["owner", "assistant"] : [as],
	};
}

export function headersOf(person: PassPerson): Record<string, string> {
	return {
		"remote-user": person.shortName,
		...(person.email ? { "remote-email": headerValue(person.email) } : {}),
		"remote-name": headerValue(person.name) || person.shortName,
		"remote-groups": person.groups.join(","),
	};
}

/** Null under the same conditions as `personOf`, and then the request is refused. */
export function identityHeaders(
	db: Db,
	personId: string,
	as: GrantHolder = "owner",
): Record<string, string> | null {
	const person = personOf(db, personId, as);
	return person && headersOf(person);
}
