import {
	NeoError,
	type OwnerDetails,
	PersonEmail,
	PersonShortName,
} from "@neo/shared";
import { and, eq, ne, sql } from "drizzle-orm";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import { appPerson } from "../db/schema.js";

// What apps are told about the owner: read and set by the panel (`appLogin.owner`) and the command line.

const MAX_DISPLAY_NAME = 100;

const ownerRow = (db: Db) =>
	db.select().from(appPerson).where(eq(appPerson.kind, "owner")).get();

export function ownerDetails(db: Db): OwnerDetails | null {
	const row = ownerRow(db);
	return row
		? {
				shortName: row.shortName,
				email: row.email,
				displayName: row.displayName,
			}
		: null;
}

/** The input as it is stored; throws NeoError INVALID for what is not taken. */
function checked(input: Partial<OwnerDetails>): Partial<OwnerDetails> {
	const { shortName, email } = input;
	const displayName = input.displayName?.trim();
	const invalid = (message: string) => new NeoError("INVALID", message);
	if (shortName !== undefined && !PersonShortName.safeParse(shortName).success)
		throw invalid(
			"A short name is lower-case letters, digits, . _ and -, up to 32, starting with a letter or _",
		);
	if (email != null && !PersonEmail.safeParse(email).success)
		throw invalid("That is not an e-mail address.");
	// apps are told it in a request header
	if (
		displayName !== undefined &&
		(displayName.length > MAX_DISPLAY_NAME || /\p{Cc}/u.test(displayName))
	)
		throw invalid(
			`A name is one line of at most ${MAX_DISPLAY_NAME} characters.`,
		);
	return {
		...(shortName === undefined ? {} : { shortName }),
		...(email === undefined ? {} : { email }),
		...(displayName === undefined ? {} : { displayName }),
	};
}

/**
 * Stores what is given; what is left out stays. A short name or an e-mail that a guest has, in any state, is a CONFLICT: apps
 * would take the two for one person.
 */
export function setOwnerDetails(
	db: Db,
	now: number,
	input: Partial<OwnerDetails>,
	by: { actor?: string; ip?: string },
): void {
	const next = checked(input);
	db.$client
		.transaction(() => {
			const person = ownerRow(db);
			if (!person)
				throw new NeoError(
					"NOT_FOUND",
					"There is no owner yet; finish the first-run setup first.",
				);
			const guestHas = (
				column: typeof appPerson.shortName | typeof appPerson.email,
				value: string,
			) =>
				db
					.select({ id: appPerson.id })
					.from(appPerson)
					.where(
						and(
							ne(appPerson.kind, "owner"),
							sql`${column} = ${value} COLLATE NOCASE`,
						),
					)
					.get() !== undefined;
			if (next.shortName && guestHas(appPerson.shortName, next.shortName))
				throw new NeoError("CONFLICT", "A guest already has that short name.");
			// one e-mail names one person, here and at a public address; a removed guest keeps theirs
			if (next.email && guestHas(appPerson.email, next.email))
				throw new NeoError(
					"CONFLICT",
					"A guest has this e-mail address, or had it: use another one.",
				);
			const renamed =
				next.shortName !== undefined && next.shortName !== person.shortName;
			db.update(appPerson)
				.set({
					...next,
					// 0 says that the short name has not been taken from the install yet, and may still be
					updatedAt: renamed || person.updatedAt !== 0 ? now : 0,
				})
				.where(eq(appPerson.id, person.id))
				.run();
			writeAudit(db, now, {
				actor: by.actor,
				ip: by.ip,
				action: "app-login.owner.changed",
			});
		})
		.immediate();
}
