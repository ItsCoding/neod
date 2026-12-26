import { createHash, randomBytes } from "node:crypto";
import {
	type GatewayNames,
	type GatewayRoute,
	internalHost,
	type Network,
	type RouteAuth,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { appPerson, session } from "../db/schema.js";
import {
	type GrantEntry,
	type GrantHolder,
	type GrantKind,
	type GrantStore,
	MemoryGrants,
	TableGrants,
} from "./grant-store.js";

// Grants: the cookie (`__Host-neo_svc`) a browser holds for one protected host. Caddy asks `check` before every request of
// that host, websocket upgrades included. There are two kinds.
// `desktop` (spec 5.4): how a signed-in panel makes a desktop-only app (`auth: "neo"`) reachable for its own browser. A
// ticket (like a console ticket: 32 random bytes, 30 s, single use, bound to session and route, at most 16 open per
// session) is exchanged at `/.well-known/neo-desktop/enter` on the app's own host for the grant. It also opens a `login`
// address: the desktop shows those too.
// `login`: made by signing in to an app (`auth: "login"`). It opens `login` addresses only.
// Grants are kept in `app_grant`, the SHA-256 of the cookie only, so that open apps survive a restart of neod, and are read
// from there for every request (`grant-store.ts`). Tickets live in memory alone.

const TICKET_TTL_MS = 30_000;
const MAX_TICKETS_PER_SESSION = 16;
const MAX_GRANTS_PER_SESSION = 32;
/** A grant lasts as long as the panel session, at most this long (Q4). */
export const GRANT_MAX_MS = 12 * 60 * 60 * 1000;
/** `last_seen_at` of a grant is written this often at most. */
const SEEN_EVERY_MS = 5 * 60 * 1000;

const hashOf = (token: string) =>
	createHash("sha256").update(token).digest("hex");

export type { GrantHolder, GrantKind } from "./grant-store.js";

interface TicketEntry {
	sessionId: string;
	routeId: string;
	host: string;
	/** The session's own expiry when the ticket was issued: a grant never outlives it. */
	sessionEndsAt: number;
	expiresAt: number;
}

export interface ServiceGrantsDeps {
	clock: () => number;
	/** Every route; the grant checks its route on every request, so a switch to `none`, a rename or a delete denies at once. */
	routes: () => GatewayRoute[];
	names: () => GatewayNames | null;
	/** One indexed lookup (`Auth.isActive`): a revoked, expired or unknown session is not live. */
	isLive: (sessionId: string) => boolean;
	/** Whether a guest's sign-in is still good. Without it no grant of a guest is live. */
	isGuestLive?: (sessionId: string) => boolean;
	/** Whether the Assistant's leave for an app still runs. Without it no grant of the Assistant is live. */
	isAssistantLive?: (accessId: string) => boolean;
	ticketTtlMs?: number;
	grantMaxMs?: number;
	/** Where grants are kept between runs; memory only without. */
	db?: Db;
	/** The feature `app-login`: without it an address with `auth: "login"` is closed to every grant. */
	loginEnabled?: () => boolean;
}

export interface LoginGrantInput {
	/** Whose sign-in `sessionId` is. */
	holder: GrantHolder;
	/** Who signed in (`app_person`). */
	personId: string;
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
	| "session-ended"
	| "other-network"
	| "not-allowed";

/** Where the browser of a ticket or a grant was last seen: its network and address, as far as they are known. */
export interface SeenFrom {
	network?: Network | null | undefined;
	ip?: string | undefined;
}

/** Whether the access policy opens a window of this route from there. */
export type MayOpen = (
	from: { network: Network | null; ip: string | undefined },
	route: GatewayRoute,
) => boolean;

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
	/** The network the request comes from: a grant answers on the network it was made on. */
	network?: Network | undefined;
	/** The address the request comes from, kept to judge the grant again after a change of the LAN's ranges. */
	ip?: string | undefined;
}

export type CheckResult =
	| {
			ok: true;
			/** Set on a `login` address: who passed, for the rules of that address. */
			grant?: Pick<
				GrantEntry,
				"kind" | "holder" | "sessionId" | "personId" | "clientId"
			>;
	  }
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
	/** The last address of each desktop grant's browser, by the grant's key. */
	private readonly addresses = new Map<string, string>();
	private readonly dropListeners = new Set<(routes: GatewayRoute[]) => void>();
	private may: MayOpen | undefined;
	private readonly grants: GrantStore;
	private readonly ttl: number;
	private readonly maxMs: number;

	constructor(private readonly d: ServiceGrantsDeps) {
		this.ttl = d.ticketTtlMs ?? TICKET_TTL_MS;
		this.maxMs = d.grantMaxMs ?? GRANT_MAX_MS;
		this.grants = d.db ? new TableGrants(d.db) : new MemoryGrants();
		this.grants.removeExpired(d.clock());
	}

	/** The rule of the access policy for windows: asked when a ticket is exchanged and by `judge`. */
	guard(may: MayOpen): void {
		this.may = may;
	}

	/** Told of the routes whose desktop grants went, whatever the reason: what is open through them ends with them. */
	onDropped(listener: (routes: GatewayRoute[]) => void): void {
		this.dropListeners.add(listener);
	}

	/** The policy's rule; without a database there is no session's network to ask it about. */
	private allowed(
		network: Network | null,
		ip: string | undefined,
		route: GatewayRoute,
	): boolean {
		if (!this.may || !this.d.db) return true;
		return this.may({ network, ip }, route);
	}

	/** Every way a grant goes: by one door, so that the listeners hear of it. */
	private drop(keys: readonly string[]): void {
		const routeIds = new Set<string>();
		for (const key of keys) {
			const grant = this.grants.get(key);
			if (grant?.kind === "desktop") routeIds.add(grant.routeId);
			this.grants.delete(key);
			this.addresses.delete(key);
		}
		if (routeIds.size === 0) return;
		const routes = this.d.routes().filter((r) => routeIds.has(r.id));
		for (const listener of this.dropListeners) listener(routes);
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
	enter(ticket: string, host: string, from: SeenFrom = {}): EnterResult {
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
		const signedInOn = this.sessionNetwork(entry.sessionId);
		if (signedInOn && from.network && from.network !== signedInOn)
			return { ok: false, reason: "other-network" };
		const network = signedInOn ?? from.network ?? null;
		if (!this.allowed(network, from.ip, route))
			return { ok: false, reason: "not-allowed" };
		const made = this.make({
			kind: "desktop",
			// the desktop is the owner's: a guest never has a grant of this kind
			holder: "owner",
			personId: this.ownerPerson(),
			sessionId: entry.sessionId,
			sessionEndsAt: entry.sessionEndsAt,
			routeId: entry.routeId,
			clientId: null,
			host,
			network,
		});
		if (!made) return { ok: false, reason: "session-ended" };
		if (from.ip !== undefined) this.addresses.set(hashOf(made.grant), from.ip);
		return { ok: true, ...made };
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
		if (!this.live(input.holder, input.sessionId))
			return { ok: false, reason: "session-ended" };
		const made = this.make({ kind: "login", host, ...input });
		return made
			? { ok: true, ...made }
			: { ok: false, reason: "session-ended" };
	}

	/** The person the owner is, for a grant made from the owner's own panel; null without a database. */
	private ownerPerson(): string | null {
		const row = this.d.db
			?.select({ id: appPerson.id })
			.from(appPerson)
			.where(eq(appPerson.kind, "owner"))
			.get();
		return row?.id ?? null;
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

	/** Whether the sign-in a grant hangs on is still good, each holder asked in its own way. */
	private live(holder: GrantHolder, sessionId: string): boolean {
		if (holder === "owner") return this.d.isLive(sessionId);
		return holder === "guest"
			? (this.d.isGuestLive?.(sessionId) ?? false)
			: (this.d.isAssistantLive?.(sessionId) ?? false);
	}

	/** Null when it cannot be kept. */
	private make(input: {
		kind: GrantKind;
		holder: GrantHolder;
		sessionId: string;
		sessionEndsAt: number;
		routeId: string;
		clientId: string | null;
		host: string;
		network: Network | null;
		personId: string | null;
	}): { grant: string; maxAgeS: number } | null {
		const now = this.d.clock();
		this.sweep(now);
		const mine = this.grants.ofSession(input.holder, input.sessionId);
		const excess = Math.max(0, mine.length - MAX_GRANTS_PER_SESSION + 1);
		this.drop(mine.slice(0, excess));
		const { sessionEndsAt, ...kept } = input;
		const expiresAt = Math.min(sessionEndsAt, now + this.maxMs);
		const grant = randomBytes(32).toString("base64url");
		const stored = this.grants.put(hashOf(grant), {
			...kept,
			createdAt: now,
			expiresAt,
			lastSeenAt: now,
		});
		if (!stored) return null;
		return {
			grant,
			maxAgeS: Math.max(1, Math.floor((expiresAt - now) / 1000)),
		};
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
			this.drop([key]);
			return deny("expired", 401, true);
		}
		if (grant.host !== input.host) return deny("wrong-host");
		const route = this.d.routes().find((r) => r.id === grant.routeId);
		if (!route) {
			this.drop([key]);
			return deny("route-gone", 401, true);
		}
		if (
			!this.opens(grant.kind, route.auth) ||
			this.hostOf(route) !== input.host
		) {
			// Switched to `none` (a `login` grant: also to desktop-only), or renamed: the grant is dead for good.
			this.drop([key]);
			return deny("route-not-neo", 401, true);
		}
		if (!this.live(grant.holder, grant.sessionId)) {
			this.revokeSession(grant.sessionId, grant.holder);
			return deny("session-ended", 401, true);
		}
		// Not dead for good: back on that network it counts again. A desktop grant without a known network (no database) is
		// not compared.
		const compared =
			route.auth === "login" ||
			(input.network !== undefined && grant.network !== null);
		if (compared && input.network !== grant.network)
			return deny("other-network");
		if (grant.kind === "desktop" && input.ip !== undefined)
			this.addresses.set(key, input.ip);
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
		if (now - grant.lastSeenAt >= SEEN_EVERY_MS) this.grants.seen(key, now);
		if (route.auth !== "login") return { ok: true };
		const { kind, holder, sessionId, personId, clientId } = grant;
		return {
			ok: true,
			grant: { kind, holder, sessionId, personId, clientId },
		};
	}

	/** Sign out of one app: the grant of this cookie, on its own host only. */
	revoke(cookie: string, host: string): GrantHolder | null {
		const key = hashOf(cookie);
		const grant = this.grants.get(key);
		if (!grant || grant.host !== host) return null;
		this.drop([key]);
		return grant.holder;
	}

	/** Logout and `neo sessions revoke` call this; `check` would deny anyway (it asks `isLive` on every request). */
	revokeSession(sessionId: string, holder: GrantHolder = "owner"): void {
		this.drop(this.grants.ofSession(holder, sessionId));
		for (const [id, t] of this.tickets)
			if (t.sessionId === sessionId) this.tickets.delete(id);
	}

	/** Drops the grants and tickets of a route (switched to `none`, deleted). `check` would deny anyway. */
	revokeRoute(routeId: string): void {
		this.drop(this.grants.ofRoute(routeId));
		for (const [id, t] of this.tickets)
			if (t.routeId === routeId) this.tickets.delete(id);
	}

	/** Open tickets and live grants of a session (tests). */
	count(sessionId: string): { tickets: number; grants: number } {
		return {
			tickets: [...this.tickets.values()].filter(
				(t) => t.sessionId === sessionId,
			).length,
			grants: this.grants.ofSession("owner", sessionId).length,
		};
	}

	/**
	 * Judges every desktop ticket and grant again as a session is judged: it is still live (the sign-in rules), its browser is
	 * still on the network it signed in on (the LAN's ranges), and the levels still open the window. Grants of signing in to
	 * an app go by that app's own rules and stay.
	 */
	judge(): void {
		const stays = (
			sessionId: string,
			route: GatewayRoute,
			ip: string | undefined,
		) =>
			this.d.isLive(sessionId) &&
			this.allowed(this.sessionNetwork(sessionId), ip, route);
		const routes = this.d.routes();
		for (const [id, t] of this.tickets) {
			const route = routes.find((r) => r.id === t.routeId);
			if (!route || !stays(t.sessionId, route, undefined))
				this.tickets.delete(id);
		}
		this.drop(
			routes.flatMap((route) =>
				this.grants.ofRoute(route.id).filter((key) => {
					const grant = this.grants.get(key);
					return (
						grant?.kind === "desktop" &&
						!stays(grant.sessionId, route, this.addresses.get(key))
					);
				}),
			),
		);
	}

	/** Removes what has expired. Also run every ten minutes, so that the table does not collect dead rows. */
	sweep(now: number = this.d.clock()): void {
		for (const [id, t] of this.tickets)
			if (now > t.expiresAt) this.tickets.delete(id);
		// the desktop's own first, one by one, so that what is open through them is told
		this.drop(
			this.d
				.routes()
				.flatMap((route) => this.grants.ofRoute(route.id))
				.filter((key) => {
					const grant = this.grants.get(key);
					return grant?.kind === "desktop" && now >= grant.expiresAt;
				}),
		);
		this.grants.removeExpired(now);
	}
}
