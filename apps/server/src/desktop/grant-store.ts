import { randomUUID } from "node:crypto";
import type { Network } from "@neo/shared";
import { and, asc, eq, lte, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { appGrant, appPerson } from "../db/schema.js";

// Where the grants of `grants.ts` are, keyed by the SHA-256 of the cookie value. `TableGrants` keeps nothing in memory: the
// command line writes the same database, so whatever can take a right away is read again for every request.
// `MemoryGrants` is for a `ServiceGrants` without a database (tests of the desktop's side).

export type GrantKind = "desktop" | "login";

export interface GrantEntry {
	kind: GrantKind;
	/** The owner's sign-in to neod. */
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
	ofSession(sessionId: string): string[];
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

	ofSession(sessionId: string): string[] {
		return [...this.all]
			.filter(([, g]) => g.sessionId === sessionId)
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
			.select({ grant: appGrant })
			.from(appGrant)
			.innerJoin(appPerson, eq(appPerson.id, appGrant.personId))
			.where(and(eq(appGrant.tokenHash, key), eq(appPerson.state, "active")))
			.get();
		const row = found?.grant;
		// a grant without a session would be a guest's: nothing makes one yet, and nothing here could end it
		if (!row || row.sessionId === null) return undefined;
		return {
			kind: row.kind,
			sessionId: row.sessionId,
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
		const person = this.db
			.select({ id: appPerson.id })
			.from(appPerson)
			.where(eq(appPerson.kind, "owner"))
			.get();
		if (!person || entry.network === null) return false;
		this.db
			.insert(appGrant)
			.values({
				id: randomUUID(),
				tokenHash: key,
				kind: entry.kind,
				personId: person.id,
				sessionId: entry.sessionId,
				routeId: entry.routeId,
				clientId: entry.clientId,
				host: entry.host,
				subject: person.id,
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

	ofSession(sessionId: string): string[] {
		return this.db
			.select({ key: appGrant.tokenHash })
			.from(appGrant)
			.where(eq(appGrant.sessionId, sessionId))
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
