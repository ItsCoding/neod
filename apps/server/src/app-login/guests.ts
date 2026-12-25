import { createHash, randomBytes } from "node:crypto";
import {
	GuestShortName,
	hasUnsafeNameChar,
	NeoError,
	PersonEmail,
	type PersonState,
} from "@neo/shared";
import { and, asc, eq, isNull, ne, sql } from "drizzle-orm";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import {
	appGrant,
	appInvite,
	appPasskey,
	appPerson,
	appSession,
} from "../db/schema.js";
import { createRecords } from "./public/records.js";

// Guest accounts and their invitation links. A guest signs in to apps and never to neod: a row of `app_person` of kind
// `guest`, never one of `owner` or `session`. Every function here takes the row by its id and that kind, so none of them can
// touch the owner. Nothing is kept in memory: the command line writes the same database.

export const GUEST_INVITE_TTL_MS = 3 * 24 * 60 * 60 * 1000;
/** Removed guests do not count. */
export const MAX_GUESTS = 50;

/** Who did it, for the audit line. */
export interface By {
	actor?: string | undefined;
	ip?: string;
	detail?: Record<string, unknown>;
}

export interface GuestRecord {
	id: string;
	shortName: string;
	email: string;
	displayName: string;
	state: PersonState;
	createdAt: number;
	/** When the state last changed. */
	stateSince: number;
	/** The end of the open invitation link; null: none is open. */
	inviteUntil: number | null;
	/** A restore passed over them and they were not switched on since: their passkeys are as in the backup. */
	fromBackup: boolean;
}

/** An open invitation, or why one that was made here is over. */
export type Invitation =
	{ inviteId: string; personId: string } | { closed: "used" | "expired" };

export interface Guests {
	list(): GuestRecord[];
	get(id: string): GuestRecord | null;
	add(
		input: { name: string; email: string; shortName: string },
		by: By,
	): { id: string; secret: string; expiresAt: number };
	newLink(id: string, by: By): { secret: string; expiresAt: number };
	/** Null: no invitation has this secret. */
	invitation(secret: string): Invitation | null;
	switchOff(id: string, by: By): void;
	/** `fromBackup`: neod was restored since they were last switched on, so their passkeys are as in the backup. */
	switchOn(id: string, by: By): { fromBackup: boolean };
	remove(id: string, by: By): void;
	undo(id: string, by: By): void;
	signOutEverywhere(id: string, by: By): void;
	/** Ends one app's grant of a guest; their sign-in on the sign-in host stays. */
	signOutApp(id: string, grantId: string, by: By): void;
}

export const secretHash = (secret: string): string =>
	createHash("sha256").update(secret).digest("hex");
const newSecret = () => randomBytes(32).toString("base64url");

type Row = typeof appPerson.$inferSelect;

/** `changed`: somebody was switched off or on, removed or brought back. */
export function createGuests(
	db: Db,
	clock: () => number,
	changed: () => void = () => {},
): Guests {
	const guestRow = (id: string): Row | undefined =>
		db
			.select()
			.from(appPerson)
			.where(and(eq(appPerson.id, id), eq(appPerson.kind, "guest")))
			.get();

	const must = (id: string): Row => {
		const row = guestRow(id);
		if (!row) throw new NeoError("NOT_FOUND", "There is no such guest.");
		return row;
	};

	const record = (row: Row, now: number): GuestRecord => {
		const open = db
			.select({ until: appInvite.expiresAt })
			.from(appInvite)
			.where(and(eq(appInvite.personId, row.id), isNull(appInvite.usedAt)))
			.get();
		return {
			id: row.id,
			shortName: row.shortName,
			email: row.email ?? "",
			displayName: row.displayName,
			state: row.state,
			createdAt: row.createdAt,
			stateSince: row.updatedAt,
			inviteUntil: open && open.until > now ? open.until : null,
			fromBackup: row.restoredAt !== null,
		};
	};

	const note = (action: string, id: string, by: By) =>
		writeAudit(db, clock(), {
			action,
			target: id,
			...(by.actor === undefined ? {} : { actor: by.actor }),
			...(by.ip === undefined ? {} : { ip: by.ip }),
			...(by.detail === undefined ? {} : { detail: by.detail }),
		});

	const full = () =>
		db
			.select({ id: appPerson.id })
			.from(appPerson)
			.where(and(eq(appPerson.kind, "guest"), ne(appPerson.state, "removed")))
			.all().length >= MAX_GUESTS;
	const tooMany = () =>
		new NeoError("INVALID", `neod takes no more than ${MAX_GUESTS} guests.`);

	/** The one open link of a guest: whatever was open before is gone. */
	const link = (personId: string) => {
		const now = clock();
		const secret = newSecret();
		const expiresAt = now + GUEST_INVITE_TTL_MS;
		db.delete(appInvite)
			.where(and(eq(appInvite.personId, personId), isNull(appInvite.usedAt)))
			.run();
		db.insert(appInvite)
			.values({
				id: randomBytes(16).toString("hex"),
				personId,
				secretHash: secretHash(secret),
				createdAt: now,
				expiresAt,
			})
			.run();
		return { secret, expiresAt };
	};

	const records = createRecords(db, clock);
	/** At the gateway's addresses and at what the public sign-in gave out: both end at the next request. */
	const endSignIns = (personId: string) => {
		db.delete(appGrant).where(eq(appGrant.personId, personId)).run();
		db.delete(appSession).where(eq(appSession.personId, personId)).run();
		records.endFor(personId);
	};
	const endLinks = (personId: string) =>
		db.delete(appInvite).where(eq(appInvite.personId, personId)).run();

	const setState = (row: Row, state: PersonState) => {
		if (row.state === state) return;
		db.update(appPerson)
			.set({ state, updatedAt: clock() })
			.where(and(eq(appPerson.id, row.id), eq(appPerson.kind, "guest")))
			.run();
	};

	const removedAlready = (row: Row) => {
		if (row.state === "removed")
			throw new NeoError(
				"CONFLICT",
				"This guest was removed. Bring them back first.",
			);
	};

	return {
		list() {
			const now = clock();
			return db
				.select()
				.from(appPerson)
				.where(eq(appPerson.kind, "guest"))
				.orderBy(asc(appPerson.createdAt), sql`rowid`)
				.all()
				.map((row) => record(row, now));
		},

		get(id) {
			const row = guestRow(id);
			return row ? record(row, clock()) : null;
		},

		add(input, by) {
			const name = input.name.trim();
			if (name.length === 0 || name.length > 100 || hasUnsafeNameChar(name))
				throw new NeoError(
					"INVALID",
					"A name is one line of 1 to 100 plain characters.",
				);
			const email = PersonEmail.safeParse(input.email);
			if (!email.success)
				throw new NeoError("INVALID", "That is no e-mail address.");
			const shortName = GuestShortName.safeParse(input.shortName);
			if (!shortName.success)
				throw new NeoError(
					"INVALID",
					shortName.error.issues[0]?.message ?? "That is no short name.",
				);
			const made = db.transaction(() => {
				const owner = db
					.select({ email: appPerson.email })
					.from(appPerson)
					.where(eq(appPerson.kind, "owner"))
					.get();
				if (!owner?.email)
					throw new NeoError(
						"INVALID",
						"Set your own e-mail first: under Settings, Guests, or on the server with `sudo neo app-login owner --email <address>`",
					);
				// over every row, removed ones too: an app keeps its accounts by these
				const taken = (
					column: typeof appPerson.email | typeof appPerson.shortName,
					value: string,
				) =>
					db
						.select({ id: appPerson.id })
						.from(appPerson)
						.where(sql`${column} = ${value} COLLATE NOCASE`)
						.get() !== undefined;
				if (taken(appPerson.email, email.data))
					throw new NeoError("CONFLICT", "This e-mail is taken.");
				if (taken(appPerson.shortName, shortName.data))
					throw new NeoError("CONFLICT", "This short name is taken.");
				if (full()) throw tooMany();
				const now = clock();
				const id = randomBytes(16).toString("hex");
				db.insert(appPerson)
					.values({
						id,
						kind: "guest",
						shortName: shortName.data,
						email: email.data,
						displayName: name,
						state: "invited",
						createdAt: now,
						updatedAt: now,
						userHandle: randomBytes(32).toString("base64url"),
					})
					.run();
				const made = { id, ...link(id) };
				note("guest.added", id, by);
				return made;
			});
			return made;
		},

		newLink(id, by) {
			return db.transaction(() => {
				const row = must(id);
				if (row.state !== "invited" && row.state !== "active")
					throw new NeoError(
						"CONFLICT",
						"A guest who is switched off or removed gets no link.",
					);
				const made = link(id);
				note("guest.link.made", id, by);
				return made;
			});
		},

		invitation(secret) {
			const found = db
				.select({
					inviteId: appInvite.id,
					personId: appInvite.personId,
					usedAt: appInvite.usedAt,
					expiresAt: appInvite.expiresAt,
					state: appPerson.state,
				})
				.from(appInvite)
				.innerJoin(
					appPerson,
					and(
						eq(appPerson.id, appInvite.personId),
						eq(appPerson.kind, "guest"),
					),
				)
				.where(eq(appInvite.secretHash, secretHash(secret)))
				.get();
			if (!found) return null;
			if (found.state !== "invited" && found.state !== "active") return null;
			if (found.usedAt !== null) return { closed: "used" };
			if (clock() >= found.expiresAt) return { closed: "expired" };
			return { inviteId: found.inviteId, personId: found.personId };
		},

		switchOff(id, by) {
			db.transaction(() => {
				const row = must(id);
				removedAlready(row);
				setState(row, "off");
				endSignIns(id);
				endLinks(id);
				note("guest.switched-off", id, by);
			});
			changed();
		},

		switchOn(id, by) {
			const fromBackup = db.transaction(() => {
				const row = must(id);
				removedAlready(row);
				if (row.state === "off") {
					const passkey = db
						.select({ id: appPasskey.id })
						.from(appPasskey)
						.where(eq(appPasskey.personId, id))
						.get();
					setState(row, passkey ? "active" : "invited");
				}
				if (row.restoredAt !== null)
					db.update(appPerson)
						.set({ restoredAt: null })
						.where(and(eq(appPerson.id, id), eq(appPerson.kind, "guest")))
						.run();
				note("guest.switched-on", id, by);
				return row.restoredAt !== null;
			});
			changed();
			return { fromBackup };
		},

		remove(id, by) {
			db.transaction(() => {
				const row = must(id);
				setState(row, "removed");
				endSignIns(id);
				endLinks(id);
				db.delete(appPasskey).where(eq(appPasskey.personId, id)).run();
				note("guest.removed", id, by);
			});
			changed();
		},

		undo(id, by) {
			db.transaction(() => {
				const row = must(id);
				if (row.state !== "removed")
					throw new NeoError("CONFLICT", "This guest was not removed.");
				if (full()) throw tooMany();
				setState(row, "off");
				note("guest.undone", id, by);
			});
			changed();
		},

		signOutEverywhere(id, by) {
			db.transaction(() => {
				must(id);
				endSignIns(id);
				note("guest.signed-out", id, by);
			});
		},

		signOutApp(id, grantId, by) {
			db.transaction(() => {
				must(id);
				const { changes } = db
					.delete(appGrant)
					.where(
						and(
							eq(appGrant.id, grantId),
							eq(appGrant.personId, id),
							eq(appGrant.kind, "login"),
						),
					)
					.run();
				if (changes === 0)
					throw new NeoError("NOT_FOUND", "There is no such sign-in.");
				note("guest.app.signed-out", id, by);
			});
		},
	};
}
