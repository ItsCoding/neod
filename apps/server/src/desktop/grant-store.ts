import { randomUUID } from "node:crypto";
import type { Network } from "@neo/shared";
import { and, asc, eq, lte, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { appGrant, appPerson, appSession } from "../db/schema.js";

// Where the grants of `grants.ts` are, keyed by the SHA-256 of the cookie value. `TableGrants` keeps nothing in memory: the
// command line writes the same database, so whatever can take a right away is read again for every request.
// `MemoryGrants` is for a `ServiceGrants` without a database (tests of the desktop's side).

export type GrantKind = "desktop" | "login";

/**
 * Who holds a grant: the owner (a session of the panel), a guest (a session of the sign-in host, `app_session`) or the
 * Assistant (the owner's leave for one app, `app_assistant_access`; for one request only).
 */
export type GrantHolder = "owner" | "guest" | "assistant";

export interface GrantEntry {
	kind: GrantKind;
	holder: GrantHolder;
	/** What it ends with: a session of the panel, of the sign-in host for a guest, or the Assistant's leave. */
	sessionId: string;
	/** Who it is for (`app_person.id`); null without a database. */
	personId: string | null;
	/** The `app_client` of a `login` grant. */
	clientId: string | null;
	routeId: string;
	host: string;
	/** Where it was made; a `login` address answers it from there only. Null: not known. */
	network: Network | null;
	createdAt: number;
	expiresAt: number;
	lastSeenAt: number;
}

export interface GrantStore {
	get(key: string): GrantEntry | undefined;
	/** False: it cannot be kept (no owner among the people, or no network to keep it with). */
	put(key: string, entry: GrantEntry): boolean;
	delete(key: string): void;
	/** The keys of a session's grants, oldest first. */
	ofSession(holder: GrantHolder, sessionId: string): string[];
	ofRoute(routeId: string): string[];
	removeExpired(now: number): void;
	seen(key: string, at: number): void;
}

export class MemoryGrants implements GrantStore {
	private readonly all = new Map<string, GrantEntry>();

	get(key: string): GrantEntry | undefined {
		const entry = this.all.get(key);
		return entry ? { ...entry } : undefined;
	}

	put(key: string, entry: GrantEntry): boolean {
		this.all.set(key, { ...entry });
		return true;
	}

	delete(key: string): void {
		this.all.delete(key);
	}

	ofSession(holder: GrantHolder, sessionId: string): string[] {
		return [...this.all]
			.filter(([, g]) => g.holder === holder && g.sessionId === sessionId)
			.map(([key]) => key);
	}

	ofRoute(routeId: string): string[] {
		return [...this.all]
			.filter(([, g]) => g.routeId === routeId)
			.map(([key]) => key);
	}

	removeExpired(now: number): void {
		for (const [key, g] of this.all)
			if (now >= g.expiresAt) this.all.delete(key);
	}

	seen(key: string, at: number): void {
		const entry = this.all.get(key);
		if (entry) entry.lastSeenAt = at;
	}
}

export class TableGrants implements GrantStore {
	constructor(private readonly db: Db) {}

	get(key: string): GrantEntry | undefined {
		const found = this.db
			.select({
				grant: appGrant,
				personKind: appPerson.kind,
				guestPerson: appSession.personId,
			})
			.from(appGrant)
			.innerJoin(appPerson, eq(appPerson.id, appGrant.personId))
			.leftJoin(appSession, eq(appSession.id, appGrant.guestSessionId))
			.where(and(eq(appGrant.tokenHash, key), eq(appPerson.state, "active")))
			.get();
		const row = found?.grant;
		if (!row) return undefined;
		// one of the three and no more: a row with none or with two is nobody's
		const hung = (
			[
				["owner", row.sessionId],
				["guest", row.guestSessionId],
				["assistant", row.assistantAccessId],
			] as const
		).filter(([, id]) => id !== null);
		if (hung.length !== 1) return undefined;
		const [holder, sessionId] = hung[0] as [GrantHolder, string];
		// and whoever it is for is the one who signed in: the owner with the panel's or the Assistant for the owner, a guest
		// with their own
		if (
			found?.personKind !== (holder === "guest" ? "guest" : "owner") ||
			(holder === "guest" && found.guestPerson !== row.personId)
		)
			return undefined;
		return {
			kind: row.kind,
			holder,
			sessionId,
			personId: row.personId,
			clientId: row.clientId,
			routeId: row.routeId,
			host: row.host,
			network: row.network,
			createdAt: row.createdAt,
			expiresAt: row.expiresAt,
			lastSeenAt: row.lastSeenAt,
		};
	}

	put(key: string, entry: GrantEntry): boolean {
		const { personId } = entry;
		// whose grant it is, is the caller's to say: never filled in here
		if (personId === null || entry.network === null) return false;
		this.db
			.insert(appGrant)
			.values({
				id: randomUUID(),
				tokenHash: key,
				kind: entry.kind,
				personId,
				sessionId: entry.holder === "owner" ? entry.sessionId : null,
				guestSessionId: entry.holder === "guest" ? entry.sessionId : null,
				assistantAccessId:
					entry.holder === "assistant" ? entry.sessionId : null,
				routeId: entry.routeId,
				clientId: entry.clientId,
				host: entry.host,
				subject: personId,
				network: entry.network,
				createdAt: entry.createdAt,
				expiresAt: entry.expiresAt,
				lastSeenAt: entry.lastSeenAt,
			})
			.run();
		return true;
	}

	delete(key: string): void {
		this.db.delete(appGrant).where(eq(appGrant.tokenHash, key)).run();
	}

	ofSession(holder: GrantHolder, sessionId: string): string[] {
		const column = {
			owner: appGrant.sessionId,
			guest: appGrant.guestSessionId,
			assistant: appGrant.assistantAccessId,
		}[holder];
		return this.db
			.select({ key: appGrant.tokenHash })
			.from(appGrant)
			.where(eq(column, sessionId))
			.orderBy(asc(appGrant.createdAt), sql`rowid`)
			.all()
			.map((r) => r.key);
	}

	ofRoute(routeId: string): string[] {
		return this.db
			.select({ key: appGrant.tokenHash })
			.from(appGrant)
			.where(eq(appGrant.routeId, routeId))
			.all()
			.map((r) => r.key);
	}

	removeExpired(now: number): void {
		this.db.delete(appGrant).where(lte(appGrant.expiresAt, now)).run();
	}

	seen(key: string, at: number): void {
		this.db
			.update(appGrant)
			.set({ lastSeenAt: at })
			.where(eq(appGrant.tokenHash, key))
			.run();
	}
}
