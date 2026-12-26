import { createHash } from "node:crypto";
import type { GatewayRoute, Network, RouteAuth } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import {
	appClient,
	appGrant,
	appPerson,
	owner,
	session,
} from "../db/schema.js";
import { type CheckInput, ServiceGrants } from "./grants.js";

// Grants are kept in `app_grant` with a map in front: an open app survives a restart, and a `login` grant (sign-in to apps)
// is another thing than a `desktop` one.

const NAMES = { base: "example.net", sub: "lab" };
const HOST = "immich.lab.example.net";
const OTHER_HOST = "grafana.lab.example.net";
const MINUTE = 60_000;

let db: Db;
let now: number;
let live: Set<string>;
let routes: GatewayRoute[];
let ownerPerson: string;

const route = (id: string, label: string, auth: RouteAuth): GatewayRoute => ({
	id,
	label,
	listener: "internal",
	owner: { kind: "stack", id: label },
	upstream: {
		host: "192.168.1.50",
		port: 3000,
		scheme: "http",
		tlsInsecure: false,
	},
	access: { kind: "any" },
	auth,
	createdAt: 1,
	updatedAt: 1,
});

const setAuth = (label: string, auth: RouteAuth) => {
	routes = routes.map((r) => (r.label === label ? { ...r, auth } : r));
};

const addSession = (id: string, network: Network = "lan") => {
	db.insert(session)
		.values({
			id,
			tokenHash: `hash-${id}`,
			ownerId: "owner",
			createdAt: now,
			lastSeenAt: now,
			expiresAt: now + 24 * 60 * MINUTE,
			network,
		})
		.run();
	live.add(id);
};

/** As after a restart of neod: a new object over the same database. */
const start = (loginEnabled = true) =>
	new ServiceGrants({
		clock: () => now,
		routes: () => routes,
		names: () => NAMES,
		isLive: (id) => live.has(id),
		db,
		loginEnabled: () => loginEnabled,
	});

const issue = (
	grants: ServiceGrants,
	over: Partial<Parameters<ServiceGrants["issueLogin"]>[0]> = {},
) =>
	grants.issueLogin({
		holder: "owner",
		personId: db
			.select({ id: appPerson.id })
			.from(appPerson)
			.where(eq(appPerson.kind, "owner"))
			.get()?.id as string,
		sessionId: "s1",
		sessionEndsAt: now + 24 * 60 * MINUTE,
		routeId: "loginroute00",
		clientId: "client-1",
		network: "lan",
		...over,
	});

const issued = (grants: ServiceGrants) => {
	const result = issue(grants);
	if (!result.ok) throw new Error(result.reason);
	return result.grant;
};

const desktop = (grants: ServiceGrants, routeId = "neoroute0000") => {
	const ticket = grants.issueTicket("s1", now + 24 * 60 * MINUTE, routeId);
	if (!ticket) throw new Error("no ticket");
	const entered = grants.enter(ticket.ticket, ticket.host);
	if (!entered.ok) throw new Error(entered.reason);
	return entered.grant;
};

const check = (
	grants: ServiceGrants,
	grant: string,
	over: Partial<CheckInput> = {},
) =>
	grants.check({
		cookie: `__Host-neo_svc=${grant}`,
		host: HOST,
		method: "GET",
		secFetchSite: "same-origin",
		upgrade: false,
		network: "lan",
		...over,
	});

const reason = (result: ReturnType<ServiceGrants["check"]>) =>
	result.ok ? "ok" : result.reason;

const rows = () => db.select().from(appGrant).all();

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	now = 1_800_000_000_000;
	live = new Set();
	db.insert(owner)
		.values({ id: "owner", passwordHash: "x", createdAt: now })
		.run();
	ownerPerson = db
		.select()
		.from(appPerson)
		.where(eq(appPerson.kind, "owner"))
		.get()?.id as string;
	addSession("s1");
	db.insert(appClient)
		.values({
			id: "client-1",
			ownerKind: "stack",
			ownerRef: "immich",
			name: "Immich",
			policy: {},
			enabled: true,
			createdAt: now,
			updatedAt: now,
		})
		.run();
	routes = [
		route("loginroute00", "immich", "login"),
		route("neoroute0000", "grafana", "neo"),
	];
});

afterEach(() => db.$client.close());

describe("what is kept", () => {
	test("only the hash of the cookie, with who, where from and until when", () => {
		const grant = issued(start());
		expect(rows()).toHaveLength(1);
		const [row] = rows();
		expect(row).toMatchObject({
			kind: "login",
			tokenHash: createHash("sha256").update(grant).digest("hex"),
			personId: ownerPerson,
			subject: ownerPerson,
			sessionId: "s1",
			routeId: "loginroute00",
			clientId: "client-1",
			host: HOST,
			network: "lan",
			createdAt: now,
			expiresAt: now + 12 * 60 * MINUTE,
		});
		expect(JSON.stringify(rows())).not.toContain(grant);
	});

	test("a desktop grant is kept too, with the network of its sign-in", () => {
		addSession("s2", "tailscale");
		const grants = start();
		const ticket = grants.issueTicket("s2", now + MINUTE, "neoroute0000");
		grants.enter(ticket?.ticket ?? "", OTHER_HOST);
		expect(rows()[0]).toMatchObject({
			kind: "desktop",
			sessionId: "s2",
			clientId: null,
			network: "tailscale",
			expiresAt: now + MINUTE,
		});
	});

	test("an app stays open across a restart of neod, both kinds", () => {
		const before = start();
		const login = issued(before);
		const desk = desktop(before);
		const after = start();
		expect(reason(check(after, login))).toBe("ok");
		expect(reason(check(after, desk, { host: OTHER_HOST }))).toBe("ok");
		expect(after.count("s1").grants).toBe(2);
	});

	test("after a restart an expired grant is gone, and its row", () => {
		const grant = issued(start());
		now += 12 * 60 * MINUTE;
		const after = start();
		expect(reason(check(after, grant))).toBe("unknown-grant");
		expect(rows()).toEqual([]);
	});

	test("after a restart a grant of an ended session is refused and removed", () => {
		const grant = issued(start());
		live.delete("s1");
		const after = start();
		expect(reason(check(after, grant))).toBe("session-ended");
		expect(rows()).toEqual([]);
	});

	test("the sweep removes what has expired, from memory and from the table", () => {
		const grants = start();
		issued(grants);
		now += 12 * 60 * MINUTE - 1;
		grants.sweep();
		expect(rows()).toHaveLength(1);
		now += 1;
		grants.sweep();
		expect(rows()).toEqual([]);
		expect(grants.count("s1").grants).toBe(0);
	});

	test("last seen is written at most every five minutes", () => {
		const grants = start();
		const grant = issued(grants);
		const made = now;
		now += 4 * MINUTE;
		check(grants, grant);
		expect(rows()[0]?.lastSeenAt).toBe(made);
		now += MINUTE;
		check(grants, grant);
		expect(rows()[0]?.lastSeenAt).toBe(made + 5 * MINUTE);
		now += MINUTE;
		check(grants, grant);
		expect(rows()[0]?.lastSeenAt).toBe(made + 5 * MINUTE);
	});

	test("a refused request does not count as seen", () => {
		const grants = start();
		const grant = issued(grants);
		const made = now;
		now += 10 * MINUTE;
		check(grants, grant, { network: "tailscale" });
		expect(rows()[0]?.lastSeenAt).toBe(made);
	});

	test("never more than 32 per session, the oldest goes, and its row", () => {
		const grants = start();
		const first = issued(grants);
		for (let i = 0; i < 32; i++) issued(grants);
		expect(rows()).toHaveLength(32);
		expect(reason(check(grants, first))).toBe("unknown-grant");
	});

	test("revoking a session or a route removes the rows", () => {
		const grants = start();
		issued(grants);
		desktop(grants);
		grants.revokeRoute("neoroute0000");
		expect(rows().map((r) => r.kind)).toEqual(["login"]);
		grants.revokeSession("s1");
		expect(rows()).toEqual([]);
	});

	test("a session that is deleted takes its grants along", () => {
		const grants = start();
		const grant = issued(grants);
		db.delete(session).where(eq(session.id, "s1")).run();
		live.delete("s1");
		expect(rows()).toEqual([]);
		expect(reason(check(grants, grant))).toBe("unknown-grant");
	});
});

describe("what another process writes counts at the next request", () => {
	test("a grant whose row was removed", () => {
		const grants = start();
		const grant = issued(grants);
		expect(reason(check(grants, grant))).toBe("ok");
		db.delete(appGrant).run();
		expect(reason(check(grants, grant))).toBe("unknown-grant");
	});

	test("a person who is not active", () => {
		const grants = start();
		const grant = issued(grants);
		db.insert(appPerson)
			.values({
				id: "0123456789abcdef0123456789abcdef",
				kind: "guest",
				shortName: "kim",
				state: "off",
				createdAt: now,
				updatedAt: now,
			})
			.run();
		db.update(appGrant)
			.set({ personId: "0123456789abcdef0123456789abcdef" })
			.run();
		expect(reason(check(grants, grant))).toBe("unknown-grant");
	});
});

describe("a login grant", () => {
	test("of the owner's sign-in is nobody's when it names a guest", () => {
		const grants = start();
		const grant = issued(grants);
		expect(reason(check(grants, grant))).toBe("ok");
		db.insert(appPerson)
			.values({
				id: "0123456789abcdef0123456789abcdef",
				kind: "guest",
				shortName: "kim",
				state: "active",
				createdAt: now,
				updatedAt: now,
			})
			.run();
		db.update(appGrant)
			.set({ personId: "0123456789abcdef0123456789abcdef" })
			.run();
		expect(reason(check(grants, grant))).toBe("unknown-grant");
	});

	test("is of the person the caller names, never filled in with another", () => {
		const grants = start();
		db.insert(appPerson)
			.values({
				id: "0123456789abcdef0123456789abcdef",
				kind: "guest",
				shortName: "kim",
				state: "active",
				createdAt: now,
				updatedAt: now,
			})
			.run();
		expect(
			issue(grants, { personId: "0123456789abcdef0123456789abcdef" }).ok,
		).toBe(true);
		expect(rows().map((r) => r.personId)).toEqual([
			"0123456789abcdef0123456789abcdef",
		]);
		expect(issue(grants, { personId: null as never }).ok).toBe(false);
		expect(rows()).toHaveLength(1);
	});

	test("opens its login address and no other", () => {
		const grants = start();
		const grant = issued(grants);
		expect(reason(check(grants, grant))).toBe("ok");
		expect(reason(check(grants, grant, { host: OTHER_HOST }))).toBe(
			"wrong-host",
		);
	});

	test("is refused once the address is desktop-only, for good", () => {
		const grants = start();
		const grant = issued(grants);
		setAuth("immich", "neo");
		expect(reason(check(grants, grant))).toBe("route-not-neo");
		setAuth("immich", "login");
		expect(reason(check(grants, grant))).toBe("unknown-grant");
		expect(rows()).toEqual([]);
	});

	test("is refused once the address is open", () => {
		const grants = start();
		const grant = issued(grants);
		setAuth("immich", "none");
		expect(reason(check(grants, grant))).toBe("route-not-neo");
	});

	test("counts only on the network it was made on, and is kept for the way back", () => {
		const grants = start();
		const grant = issued(grants);
		for (const network of ["tailscale", "internet", undefined] as const)
			expect(reason(check(grants, grant, { network }))).toBe("other-network");
		expect(reason(check(grants, grant))).toBe("ok");
	});

	test("is not made for an address that is not login, for an ended session or an unknown one", () => {
		const grants = start();
		expect(issue(grants, { routeId: "neoroute0000" })).toEqual({
			ok: false,
			reason: "route-not-login",
		});
		expect(issue(grants, { routeId: "nothing00000" })).toEqual({
			ok: false,
			reason: "route-gone",
		});
		live.delete("s1");
		expect(issue(grants)).toEqual({ ok: false, reason: "session-ended" });
		expect(rows()).toEqual([]);
	});

	test("never lasts longer than the session", () => {
		const grants = start();
		const result = issue(grants, { sessionEndsAt: now + 10 * MINUTE });
		expect(result).toMatchObject({ ok: true, maxAgeS: 600 });
		expect(rows()[0]?.expiresAt).toBe(now + 10 * MINUTE);
	});
});

describe("a desktop grant", () => {
	test("also opens a login address: it was opened in the neod desktop", () => {
		const grants = start();
		const grant = desktop(grants, "loginroute00");
		expect(reason(check(grants, grant))).toBe("ok");
		expect(reason(check(grants, grant, { network: "tailscale" }))).toBe(
			"other-network",
		);
	});

	test("stays valid when its address changes between desktop-only and login", () => {
		const grants = start();
		const grant = desktop(grants);
		setAuth("grafana", "login");
		expect(reason(check(grants, grant, { host: OTHER_HOST }))).toBe("ok");
		setAuth("grafana", "neo");
		expect(reason(check(grants, grant, { host: OTHER_HOST }))).toBe("ok");
	});

	test("on a desktop-only address answers on the network of the session it came from only", () => {
		const grants = start();
		const grant = desktop(grants);
		expect(
			reason(check(grants, grant, { host: OTHER_HOST, network: "lan" })),
		).toBe("ok");
		expect(
			reason(check(grants, grant, { host: OTHER_HOST, network: "tailscale" })),
		).toBe("other-network");
		// not dead for good: back on that network it counts again
		expect(
			reason(check(grants, grant, { host: OTHER_HOST, network: "lan" })),
		).toBe("ok");
	});
});

describe("without the feature app-login", () => {
	test("a login address stays closed: no ticket, no grant, and a kept grant is refused", () => {
		const kept = issued(start(true));
		const grants = start(false);
		expect(grants.issueTicket("s1", now + MINUTE, "loginroute00")).toBe(
			undefined,
		);
		expect(issue(grants)).toEqual({ ok: false, reason: "route-not-login" });
		expect(reason(check(grants, kept))).toBe("route-not-neo");
	});
});
