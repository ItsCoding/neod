import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	type GatewayNames,
	type GatewayRoute,
	internalHost,
	type Network,
	type RouteAuth,
} from "@neo/shared";
import { eq, lte } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { appGrant, appPerson, session } from "../db/schema.js";

// Grants: the cookie (`__Host-neo_svc`) a browser holds for one protected host. Caddy asks `check` before every request of
// that host, websocket upgrades included. There are two kinds.
// `desktop` (spec 5.4): how a signed-in panel makes a desktop-only app (`auth: "neo"`) reachable for its own browser. A
// ticket (like a console ticket: 32 random bytes, 30 s, single use, bound to session and route, at most 16 open per
// session) is exchanged at `/.well-known/neo-desktop/enter` on the app's own host for the grant. It also opens a `login`
// address: the desktop shows those too.
// `login`: made by signing in to an app (`auth: "login"`). It opens `login` addresses only.
// Grants are kept in `app_grant`, the SHA-256 of the cookie only, so that open apps survive a restart of neod; a map in
// front answers the requests. Tickets live in memory alone.

const TICKET_TTL_MS = 30_000;
const MAX_TICKETS_PER_SESSION = 16;
const MAX_GRANTS_PER_SESSION = 32;
/** A grant lasts as long as the panel session, at most this long (Q4). */
export const GRANT_MAX_MS = 12 * 60 * 60 * 1000;
/** `last_seen_at` of a grant is written this often at most. */
const SEEN_EVERY_MS = 5 * 60 * 1000;

const hashOf = (token: string) =>
	createHash("sha256").update(token).digest("hex");

export type GrantKind = "desktop" | "login";

interface TicketEntry {
	sessionId: string;
	routeId: string;
	host: string;
	/** The session's own expiry when the ticket was issued: a grant never outlives it. */
	sessionEndsAt: number;
	expiresAt: number;
}

interface GrantEntry {
	kind: GrantKind;
	/** The owner's sign-in to neod. */
	sessionId: string;
	routeId: string;
	host: string;
	/** Where it was made; a `login` address answers it from there only. Null: not known. */
	network: Network | null;
	expiresAt: number;
	/** As last written to the table. */
	lastSeenAt: number;
}

export interface ServiceGrantsDeps {
	clock: () => number;
	/** Every route; the grant checks its route on every request, so a switch to `none`, a rename or a delete denies at once. */
	routes: () => GatewayRoute[];
	names: () => GatewayNames | null;
	/** One indexed lookup (`Auth.isActive`): a revoked, expired or unknown session is not live. */
	isLive: (sessionId: string) => boolean;
	ticketTtlMs?: number;
	grantMaxMs?: number;
	/** Where grants are kept between runs; memory only without. */
	db?: Db;
	/** The feature `app-login`: without it an address with `auth: "login"` is closed to every grant. */
	loginEnabled?: () => boolean;
}

export interface LoginGrantInput {
	sessionId: string;
	/** The session's own expiry: a grant never outlives it. */
	sessionEndsAt: number;
	routeId: string;
	/** The `app_client` of the address. */
	clientId: string;
	network: Network;
}

export type LoginGrantResult =
	| { ok: true; grant: string; maxAgeS: number }
	| { ok: false; reason: "route-gone" | "route-not-login" | "session-ended" };

export type TicketRefusal =
	| "unknown-ticket"
	| "expired-ticket"
	| "wrong-host"
	| "route-gone"
	| "route-not-neo"
	| "session-ended";

export type EnterResult =
	| { ok: true; grant: string; maxAgeS: number }
	| { ok: false; reason: TicketRefusal };

/** Why `check` said no. The 401s tell the panel to fetch a new ticket; the 403s are the fetch-metadata gate. */
export type DenyReason =
	| "bad-request"
	| "no-grant"
	| "duplicate-grant"
	| "unknown-grant"
	| "expired"
	| "wrong-host"
	| "route-gone"
	| "route-not-neo"
	| "session-ended"
	| "other-network"
	| "fetch-metadata"
	| "fetch-metadata-unsafe";

export interface CheckInput {
	/** The request's `Cookie` header (all lines joined), or undefined. */
	cookie?: string | undefined;
	/** The host name without a port, as Caddy's `{http.request.host}` wrote it. */
	host: string;
	method: string;
	origin?: string | undefined;
	secFetchSite?: string | undefined;
	secFetchMode?: string | undefined;
	/** The request is a protocol upgrade (a websocket). */
	upgrade: boolean;
	/** The network the request comes from; a `login` address needs it. */
	network?: Network | undefined;
}

export type CheckResult =
	| { ok: true }
	| {
			ok: false;
			reason: DenyReason;
			status: 401 | 403;
			/** The grant is dead for good: the listener also clears the browser's cookie. */
			clearCookie: boolean;
	  };

const SAFE_METHODS = new Set(["GET", "HEAD"]);

/** The one grant cookie of a `Cookie` header; `duplicate` when the name appears twice (ambiguity is a denial). */
export function grantCookieOf(
	cookie: string | undefined,
	name: string,
): { value: string | null } | "duplicate" {
	if (!cookie) return { value: null };
	const found: string[] = [];
	for (const part of cookie.split(";")) {
		const trimmed = part.trim();
		const eq = trimmed.indexOf("=");
		if (eq > 0 && trimmed.slice(0, eq) === name)
			found.push(trimmed.slice(eq + 1));
	}
	if (found.length > 1) return "duplicate";
	return { value: found[0] || null };
}

export class ServiceGrants {
	private readonly tickets = new Map<string, TicketEntry>();
	/** By the SHA-256 of the cookie value. */
	private readonly grants = new Map<string, GrantEntry>();
	private readonly ttl: number;
	private readonly maxMs: number;

	constructor(private readonly d: ServiceGrantsDeps) {
		this.ttl = d.ticketTtlMs ?? TICKET_TTL_MS;
		this.maxMs = d.grantMaxMs ?? GRANT_MAX_MS;
		this.load();
	}

	/** The grants of the last run that have not expired. */
	private load(): void {
		const { db } = this.d;
		if (!db) return;
		db.delete(appGrant).where(lte(appGrant.expiresAt, this.d.clock())).run();
		for (const row of db.select().from(appGrant).all()) {
			// a grant without a session would be a guest's: nothing makes one yet, and nothing here could end it
			if (row.sessionId === null) continue;
			this.grants.set(row.tokenHash, {
				kind: row.kind,
				sessionId: row.sessionId,
				routeId: row.routeId,
				host: row.host,
				network: row.network,
				expiresAt: row.expiresAt,
				lastSeenAt: row.lastSeenAt,
			});
		}
	}

	/** Whether a grant of this kind opens an address with this sign-in. */
	private opens(kind: GrantKind, auth: RouteAuth): boolean {
		if (auth === "neo") return kind === "desktop";
		return auth === "login" && (this.d.loginEnabled?.() ?? false);
	}

	private hostOf(route: GatewayRoute): string | null {
		const names = this.d.names();
		return names ? internalHost(route.label, names) : null;
	}

	/**
	 * A ticket for `routeId`, bound to the session and to the route's host. The caller (the tRPC mutation) already
	 * checked the session, the CSRF token, the feature and the gateway mode. `undefined`: no such desktop-only route.
	 */
	issueTicket(
		sessionId: string,
		sessionEndsAt: number,
		routeId: string,
	): { ticket: string; expiresAt: number; host: string } | undefined {
		const route = this.d.routes().find((r) => r.id === routeId);
		const host = route ? this.hostOf(route) : null;
		if (!route || !this.opens("desktop", route.auth) || !host) return undefined;
		const now = this.d.clock();
		this.sweep(now);
		// At most 16 open per session: the oldest goes (a Map keeps insertion order).
		const mine = [...this.tickets].filter(([, e]) => e.sessionId === sessionId);
		const excess = Math.max(0, mine.length - MAX_TICKETS_PER_SESSION + 1);
		for (const [ticket] of mine.slice(0, excess)) this.tickets.delete(ticket);
		const ticket = randomBytes(32).toString("base64url");
		const expiresAt = now + this.ttl;
		this.tickets.set(ticket, {
			sessionId,
			routeId,
			host,
			sessionEndsAt,
			expiresAt,
		});
		return { ticket, expiresAt, host };
	}

	/**
	 * Exchanges a ticket for a grant. Any attempt on a ticket uses it up (a ticket tried on the wrong host is dead), the
	 * session must be live and the route must still be a desktop-only route on this very host.
	 */
	enter(ticket: string, host: string): EnterResult {
		const entry = this.tickets.get(ticket);
		if (!entry) return { ok: false, reason: "unknown-ticket" };
		this.tickets.delete(ticket);
		const now = this.d.clock();
		if (now > entry.expiresAt) return { ok: false, reason: "expired-ticket" };
		if (entry.host !== host) return { ok: false, reason: "wrong-host" };
		const route = this.d.routes().find((r) => r.id === entry.routeId);
		if (!route) return { ok: false, reason: "route-gone" };
		if (!this.opens("desktop", route.auth) || this.hostOf(route) !== host)
			return { ok: false, reason: "route-not-neo" };
		if (!this.d.isLive(entry.sessionId))
			return { ok: false, reason: "session-ended" };
		const made = this.make({
			kind: "desktop",
			sessionId: entry.sessionId,
			sessionEndsAt: entry.sessionEndsAt,
			routeId: entry.routeId,
			clientId: null,
			host,
			network: this.sessionNetwork(entry.sessionId),
		});
		return made
			? { ok: true, ...made }
			: { ok: false, reason: "session-ended" };
	}

	/**
	 * A grant for an app somebody signed in to. The caller has checked who that is and by which way; this checks that the
	 * address asks for sign-in and that the session is live.
	 */
	issueLogin(input: LoginGrantInput): LoginGrantResult {
		const route = this.d.routes().find((r) => r.id === input.routeId);
		const host = route ? this.hostOf(route) : null;
		if (!route || !host) return { ok: false, reason: "route-gone" };
		if (!this.opens("login", route.auth))
			return { ok: false, reason: "route-not-login" };
		if (!this.d.isLive(input.sessionId))
			return { ok: false, reason: "session-ended" };
		const made = this.make({ kind: "login", host, ...input });
		return made
			? { ok: true, ...made }
			: { ok: false, reason: "session-ended" };
	}

	/** The network of a session, for a grant made from it; null without a database. */
	private sessionNetwork(sessionId: string): Network | null {
		const row = this.d.db
			?.select({ network: session.network })
			.from(session)
			.where(eq(session.id, sessionId))
			.get();
		return row?.network ?? null;
	}

	/** Null when it cannot be kept: no owner among the people, or a session without a network. */
	private make(input: {
		kind: GrantKind;
		sessionId: string;
		sessionEndsAt: number;
		routeId: string;
		clientId: string | null;
		host: string;
		network: Network | null;
	}): { grant: string; maxAgeS: number } | null {
		const { db } = this.d;
		const now = this.d.clock();
		this.sweep(now);
		const mine = [...this.grants].filter(
			([, g]) => g.sessionId === input.sessionId,
		);
		const excess = Math.max(0, mine.length - MAX_GRANTS_PER_SESSION + 1);
		for (const [key] of mine.slice(0, excess)) this.drop(key);
		const expiresAt = Math.min(input.sessionEndsAt, now + this.maxMs);
		const grant = randomBytes(32).toString("base64url");
		const key = hashOf(grant);
		const entry: GrantEntry = {
			kind: input.kind,
			sessionId: input.sessionId,
			routeId: input.routeId,
			host: input.host,
			network: input.network,
			expiresAt,
			lastSeenAt: now,
		};
		if (db) {
			const person = db
				.select({ id: appPerson.id })
				.from(appPerson)
				.where(eq(appPerson.kind, "owner"))
				.get();
			if (!person || input.network === null) return null;
			db.insert(appGrant)
				.values({
					id: randomUUID(),
					tokenHash: key,
					kind: entry.kind,
					personId: person.id,
					sessionId: entry.sessionId,
					routeId: entry.routeId,
					clientId: input.clientId,
					host: entry.host,
					subject: person.id,
					network: input.network,
					createdAt: now,
					expiresAt,
					lastSeenAt: now,
				})
				.run();
		}
		this.grants.set(key, entry);
		return {
			grant,
			maxAgeS: Math.max(1, Math.floor((expiresAt - now) / 1000)),
		};
	}

	private drop(key: string): void {
		this.grants.delete(key);
		this.d.db?.delete(appGrant).where(eq(appGrant.tokenHash, key)).run();
	}

	/**
	 * The decision for one request (Caddy asks this before it lets the request reach the app). All of these hold or the
	 * answer is no: the grant exists, has not expired and was issued for this very host; its route still exists under the
	 * same host with a sign-in its kind opens; its session is live (one indexed lookup per request); on a `login` address
	 * the request comes from the network the grant was made on; and the fetch-metadata gate (a cookie's SameSite does not
	 * separate sibling apps of one registrable domain, so the browser's own hints do).
	 */
	check(input: CheckInput): CheckResult {
		const deny = (
			reason: DenyReason,
			status: 401 | 403 = 401,
			clearCookie = false,
		): CheckResult => ({ ok: false, reason, status, clearCookie });
		if (!input.host || !/^[A-Za-z-]{3,20}$/.test(input.method))
			return deny("bad-request", 403);
		const cookie = grantCookieOf(input.cookie, "__Host-neo_svc");
		if (cookie === "duplicate") return deny("duplicate-grant");
		if (cookie.value === null) return deny("no-grant");
		const key = hashOf(cookie.value);
		const grant = this.grants.get(key);
		if (!grant) return deny("unknown-grant", 401, true);
		const now = this.d.clock();
		if (now >= grant.expiresAt) {
			this.drop(key);
			return deny("expired", 401, true);
		}
		if (grant.host !== input.host) return deny("wrong-host");
		const route = this.d.routes().find((r) => r.id === grant.routeId);
		if (!route) {
			this.drop(key);
			return deny("route-gone", 401, true);
		}
		if (
			!this.opens(grant.kind, route.auth) ||
			this.hostOf(route) !== input.host
		) {
			// Switched to `none` (a `login` grant: also to desktop-only), or renamed: the grant is dead for good.
			this.drop(key);
			return deny("route-not-neo", 401, true);
		}
		if (!this.d.isLive(grant.sessionId)) {
			this.revokeSession(grant.sessionId);
			return deny("session-ended", 401, true);
		}
		// Not dead for good: back on that network it counts again.
		if (route.auth === "login" && input.network !== grant.network)
			return deny("other-network");
		// The fetch-metadata gate.
		const site = input.secFetchSite ?? "";
		const mode = input.secFetchMode ?? "";
		const safe = SAFE_METHODS.has(input.method) && !input.upgrade;
		if (safe) {
			if (!(site === "same-origin" || site === "none" || mode === "navigate"))
				return deny("fetch-metadata", 403);
		} else if (
			// An unsafe method or an upgrade: same-origin, or where the browser sends no fetch metadata at all, an Origin
			// equal to the app's own.
			!(
				site === "same-origin" ||
				(site === "" && input.origin === `https://${input.host}`)
			)
		)
			return deny("fetch-metadata-unsafe", 403);
		if (now - grant.lastSeenAt >= SEEN_EVERY_MS) {
			grant.lastSeenAt = now;
			this.d.db
				?.update(appGrant)
				.set({ lastSeenAt: now })
				.where(eq(appGrant.tokenHash, key))
				.run();
		}
		return { ok: true };
	}

	/** Logout and `neo sessions revoke` call this; `check` would deny anyway (it asks `isLive` on every request). */
	revokeSession(sessionId: string): void {
		for (const [key, g] of this.grants)
			if (g.sessionId === sessionId) this.drop(key);
		for (const [id, t] of this.tickets)
			if (t.sessionId === sessionId) this.tickets.delete(id);
	}

	/** Drops the grants and tickets of a route (switched to `none`, deleted). `check` would deny anyway. */
	revokeRoute(routeId: string): void {
		for (const [key, g] of this.grants)
			if (g.routeId === routeId) this.drop(key);
		for (const [id, t] of this.tickets)
			if (t.routeId === routeId) this.tickets.delete(id);
	}

	/** Open tickets and live grants of a session (tests). */
	count(sessionId: string): { tickets: number; grants: number } {
		return {
			tickets: [...this.tickets.values()].filter(
				(t) => t.sessionId === sessionId,
			).length,
			grants: [...this.grants.values()].filter((g) => g.sessionId === sessionId)
				.length,
		};
	}

	/** Removes what has expired. Also run every ten minutes, so that the table does not collect dead rows. */
	sweep(now: number = this.d.clock()): void {
		for (const [id, t] of this.tickets)
			if (now > t.expiresAt) this.tickets.delete(id);
		for (const [key, g] of this.grants)
			if (now >= g.expiresAt) this.grants.delete(key);
		this.d.db?.delete(appGrant).where(lte(appGrant.expiresAt, now)).run();
	}
}
