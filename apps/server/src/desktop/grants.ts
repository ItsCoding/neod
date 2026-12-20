import { randomBytes } from "node:crypto";
import {
	type GatewayNames,
	type GatewayRoute,
	internalHost,
} from "@neo/shared";

// Service grants (spec 5.4): how a signed-in panel makes a desktop-only app (`auth: "neo"`) reachable for its own browser.
// A ticket (like a console ticket: 32 random bytes, 30 s, single use, bound to session and route, at most 16 open per
// session) is exchanged at `/.well-known/neo-desktop/enter` on the app's own host for a grant, which the browser keeps as
// the `__Host-neo_svc` cookie. Caddy asks `check` before every request of that host, websocket upgrades included. State is
// in memory: after a restart every grant is gone and the panel fetches a new ticket (the 401 page tells it to).

const TICKET_TTL_MS = 30_000;
const MAX_TICKETS_PER_SESSION = 16;
const MAX_GRANTS_PER_SESSION = 32;
/** A grant lasts as long as the panel session, at most this long (Q4). */
export const GRANT_MAX_MS = 12 * 60 * 60 * 1000;

interface TicketEntry {
	sessionId: string;
	routeId: string;
	host: string;
	/** The session's own expiry when the ticket was issued: a grant never outlives it. */
	sessionEndsAt: number;
	expiresAt: number;
}

interface GrantEntry {
	sessionId: string;
	routeId: string;
	host: string;
	expiresAt: number;
	issuedAt: number;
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
}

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
	private readonly grants = new Map<string, GrantEntry>();
	private readonly ttl: number;
	private readonly maxMs: number;

	constructor(private readonly d: ServiceGrantsDeps) {
		this.ttl = d.ticketTtlMs ?? TICKET_TTL_MS;
		this.maxMs = d.grantMaxMs ?? GRANT_MAX_MS;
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
		if (!route || route.auth !== "neo" || !host) return undefined;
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
		if (route.auth !== "neo" || this.hostOf(route) !== host)
			return { ok: false, reason: "route-not-neo" };
		if (!this.d.isLive(entry.sessionId))
			return { ok: false, reason: "session-ended" };
		this.sweep(now);
		const mine = [...this.grants].filter(
			([, g]) => g.sessionId === entry.sessionId,
		);
		const excess = Math.max(0, mine.length - MAX_GRANTS_PER_SESSION + 1);
		for (const [id] of mine.slice(0, excess)) this.grants.delete(id);
		const expiresAt = Math.min(entry.sessionEndsAt, now + this.maxMs);
		const grant = randomBytes(32).toString("base64url");
		this.grants.set(grant, {
			sessionId: entry.sessionId,
			routeId: entry.routeId,
			host,
			expiresAt,
			issuedAt: now,
		});
		return {
			ok: true,
			grant,
			maxAgeS: Math.max(1, Math.floor((expiresAt - now) / 1000)),
		};
	}

	/**
	 * The decision for one request (Caddy asks this before it lets the request reach the app). All of these hold or the
	 * answer is no: the grant exists, has not expired and was issued for this very host; its route still exists with
	 * `auth: "neo"` under the same host; its session is live (one indexed lookup per request); and the fetch-metadata
	 * gate (SameSite=Strict does not separate sibling apps of one registrable domain, so the browser's own hints do).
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
		const grant = this.grants.get(cookie.value);
		if (!grant) return deny("unknown-grant", 401, true);
		const now = this.d.clock();
		if (now >= grant.expiresAt) {
			this.grants.delete(cookie.value);
			return deny("expired", 401, true);
		}
		if (grant.host !== input.host) return deny("wrong-host");
		const route = this.d.routes().find((r) => r.id === grant.routeId);
		if (!route) {
			this.grants.delete(cookie.value);
			return deny("route-gone", 401, true);
		}
		if (route.auth !== "neo" || this.hostOf(route) !== input.host) {
			// Switched to `none`, or renamed: the grant is dead for good, switching back needs a new ticket.
			this.grants.delete(cookie.value);
			return deny("route-not-neo", 401, true);
		}
		if (!this.d.isLive(grant.sessionId)) {
			this.revokeSession(grant.sessionId);
			return deny("session-ended", 401, true);
		}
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
		return { ok: true };
	}

	/** Logout and `neo sessions revoke` call this; `check` would deny anyway (it asks `isLive` on every request). */
	revokeSession(sessionId: string): void {
		for (const [id, g] of this.grants)
			if (g.sessionId === sessionId) this.grants.delete(id);
		for (const [id, t] of this.tickets)
			if (t.sessionId === sessionId) this.tickets.delete(id);
	}

	/** Drops the grants and tickets of a route (switched to `none`, deleted). `check` would deny anyway. */
	revokeRoute(routeId: string): void {
		for (const [id, g] of this.grants)
			if (g.routeId === routeId) this.grants.delete(id);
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

	private sweep(now: number): void {
		for (const [id, t] of this.tickets)
			if (now > t.expiresAt) this.tickets.delete(id);
		for (const [id, g] of this.grants)
			if (now >= g.expiresAt) this.grants.delete(id);
	}
}
