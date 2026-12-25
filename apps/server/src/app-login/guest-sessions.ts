import { createHash, randomBytes, randomUUID } from "node:crypto";
import { NeoError, type Network } from "@neo/shared";
import { and, asc, eq, gt, lte, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	appGrant,
	appInvite,
	appPasskey,
	appPerson,
	appSession,
} from "../db/schema.js";
import { grantCookieOf } from "../desktop/grants.js";

// A guest's sign-in on the sign-in host: its own cookie and its own table. The panel reads neither, and no row of `session`
// is ever a guest's. Read from the database at every call.

export const GUEST_COOKIE = "__Host-neo_guest";
/** No extension: after this the passkey is asked again. */
export const GUEST_SESSION_MS = 12 * 60 * 60 * 1000;
/** Per guest; one more ends the oldest. */
export const GUEST_SESSIONS_MAX = 10;
const USER_AGENT_MAX = 300;
/** An invitation is kept this long past its end, so that its link can still say what became of it. */
const INVITE_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

export interface GuestSessions {
	create(input: {
		personId: string;
		passkeyId: string;
		network: Network;
		userAgent: string;
	}): { id: string; token: string; expiresAt: number };
	/** The session of a `Cookie` header, its network not yet judged; null: none, ended, or the guest not active. */
	of(
		cookie: string | undefined,
	): { id: string; personId: string; network: Network } | null;
	live(id: string): boolean;
	end(id: string): void;
	endAll(personId: string): void;
	sweep(): void;
}

const hashOf = (token: string) =>
	createHash("sha256").update(token).digest("hex");

export function createGuestSessions(
	db: Db,
	clock: () => number,
): GuestSessions {
	/** A session that has not ended, of a guest who is active. */
	const found = (where: ReturnType<typeof eq>) =>
		db
			.select({
				id: appSession.id,
				personId: appSession.personId,
				network: appSession.network,
			})
			.from(appSession)
			.innerJoin(
				appPerson,
				and(
					eq(appPerson.id, appSession.personId),
					eq(appPerson.kind, "guest"),
					eq(appPerson.state, "active"),
				),
			)
			.where(and(where, gt(appSession.expiresAt, clock())))
			.get() ?? null;

	return {
		create({ personId, passkeyId, network, userAgent }) {
			return db.$client.transaction(() => {
				const own = db
					.select({ id: appPasskey.id })
					.from(appPasskey)
					.innerJoin(
						appPerson,
						and(
							eq(appPerson.id, appPasskey.personId),
							eq(appPerson.kind, "guest"),
							eq(appPerson.state, "active"),
						),
					)
					.where(
						and(
							eq(appPasskey.id, passkeyId),
							eq(appPasskey.personId, personId),
						),
					)
					.get();
				if (!own) throw new NeoError("FORBIDDEN", "Not signed in.");
				const now = clock();
				const mine = db
					.select({ id: appSession.id })
					.from(appSession)
					.where(eq(appSession.personId, personId))
					.orderBy(asc(appSession.createdAt), sql`rowid`)
					.all();
				const excess = Math.max(0, mine.length - GUEST_SESSIONS_MAX + 1);
				for (const { id } of mine.slice(0, excess))
					db.delete(appSession).where(eq(appSession.id, id)).run();
				const id = randomUUID();
				const token = randomBytes(32).toString("base64url");
				const expiresAt = now + GUEST_SESSION_MS;
				db.insert(appSession)
					.values({
						id,
						tokenHash: hashOf(token),
						personId,
						passkeyId,
						network,
						userAgent: userAgent.slice(0, USER_AGENT_MAX),
						createdAt: now,
						expiresAt,
					})
					.run();
				return { id, token, expiresAt };
			})();
		},

		of(cookie) {
			const given = grantCookieOf(cookie, GUEST_COOKIE);
			if (given === "duplicate" || given.value === null) return null;
			return found(eq(appSession.tokenHash, hashOf(given.value)));
		},

		live: (id) => found(eq(appSession.id, id)) !== null,

		end(id) {
			// its grants go with the row
			db.delete(appSession).where(eq(appSession.id, id)).run();
		},

		endAll(personId) {
			db.delete(appSession).where(eq(appSession.personId, personId)).run();
		},

		sweep() {
			const now = clock();
			db.delete(appSession).where(lte(appSession.expiresAt, now)).run();
			db.delete(appInvite)
				.where(lte(appInvite.expiresAt, now - INVITE_KEPT_MS))
				.run();
		},
	};
}

/** Whether a sign-in of this person at the sign-in page still stands. */
export const hasSignIn = (db: Db, now: number, personId: string): boolean =>
	db
		.select({ id: appSession.id })
		.from(appSession)
		.where(
			and(eq(appSession.personId, personId), gt(appSession.expiresAt, now)),
		)
		.limit(1)
		.get() !== undefined;

/**
 * The apps a guest is signed in to now, one line per grant: for the owner's list, and with `sessionId` for the guest's own
 * page, which shows what that one sign-in opened.
 */
export function appSignIns(
	db: Db,
	now: number,
	personId: string,
	sessionId?: string,
) {
	return db
		.select({
			grant: appGrant.id,
			app: appGrant.routeId,
			userAgent: appSession.userAgent,
			network: appGrant.network,
			since: appGrant.createdAt,
		})
		.from(appGrant)
		.innerJoin(appSession, eq(appSession.id, appGrant.guestSessionId))
		.where(
			and(
				eq(appGrant.personId, personId),
				eq(appGrant.kind, "login"),
				sessionId === undefined
					? undefined
					: eq(appGrant.guestSessionId, sessionId),
				gt(appGrant.expiresAt, now),
				gt(appSession.expiresAt, now),
			),
		)
		.orderBy(asc(appGrant.createdAt), sql`${appGrant}.rowid`)
		.all();
}
