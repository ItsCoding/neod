import { createHash } from "node:crypto";
import { PersonEmail, PersonShortName } from "@neo/shared";
import { sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { appPerson } from "../db/schema.js";
import type { PassPerson } from "./identity.js";

// Who Cloudflare Access let in at a public address. Cloudflare decides who gets in and vouches for the e-mail address;
// neod looks that address up in its own list. Everybody there is in the group `external`, the owner too: only Cloudflare
// checked who it is.

export type PublicPerson =
	| { kind: "blocked"; personId: string }
	| { kind: "person"; person: PassPerson };

const GROUPS = ["external"];

/**
 * Null: not an e-mail address neod can pass on. Somebody who is switched off or removed is blocked. An address neod does
 * not know names itself: the short name is the address, which no person's short name can be (it holds an `@`).
 * Read from the database at every call.
 */
export function publicPerson(db: Db, email: string): PublicPerson | null {
	const given = PersonEmail.safeParse(email);
	if (!given.success) return null;
	const address = given.data.toLowerCase();
	const row = db
		.select()
		.from(appPerson)
		.where(sql`${appPerson.email} = ${address} COLLATE NOCASE`)
		.get();
	if (row?.state === "off" || row?.state === "removed")
		return { kind: "blocked", personId: row.id };
	if (!row) {
		const hash = createHash("sha256").update(address).digest("hex");
		return {
			kind: "person",
			person: {
				id: `cf:${hash.slice(0, 32)}`,
				shortName: address,
				email: address,
				name: address,
				groups: [...GROUPS],
				via: "cloudflare",
			},
		};
	}
	const short = PersonShortName.safeParse(row.shortName);
	const shortName = short.success ? short.data : address;
	const stored = PersonEmail.safeParse(row.email);
	return {
		kind: "person",
		person: {
			id: row.id,
			shortName,
			// as neod has it, so that an app is given the same string at home and here
			email: stored.success ? stored.data : address,
			name: row.displayName.trim() ? row.displayName : shortName,
			groups: [...GROUPS],
			via: "cloudflare",
		},
	};
}
