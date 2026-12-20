import type { GatewayRoute } from "@neo/shared";
import { beforeEach, describe, expect, test } from "vitest";
import { type CheckInput, GRANT_MAX_MS, ServiceGrants } from "./grants.js";

const NAMES = { base: "example.test", sub: "lab" } as const;
const HOST = "notes.lab.example.test";
const HOUR = 3_600_000;

let now: number;
let routes: GatewayRoute[];
let live: Set<string>;
let grants: ServiceGrants;

const route = (over: Partial<GatewayRoute> = {}): GatewayRoute => ({
	id: "aaaaaaaaaaaa",
	label: "notes",
	listener: "internal",
	owner: { kind: "stack", id: "notes" },
	upstream: {
		host: "172.30.1.2",
		port: 80,
		scheme: "http",
		tlsInsecure: false,
	},
	access: { kind: "any" },
	auth: "neo",
	createdAt: 1,
	updatedAt: 1,
	...over,
});

beforeEach(() => {
	now = 1_000_000;
	routes = [route()];
	live = new Set(["s1", "s2"]);
	grants = new ServiceGrants({
		clock: () => now,
		routes: () => routes,
		names: () => NAMES,
		isLive: (id) => live.has(id),
	});
});

/** Issues a ticket for s1 and exchanges it: the cookie header a browser would send. */
function signIn(session = "s1", sessionEndsAt = now + 30 * 24 * HOUR) {
	const issued = grants.issueTicket(session, sessionEndsAt, "aaaaaaaaaaaa");
	if (!issued) throw new Error("no ticket");
	const entered = grants.enter(issued.ticket, HOST);
	if (!entered.ok) throw new Error(`enter: ${entered.reason}`);
	return { cookie: `__Host-neo_svc=${entered.grant}`, ...entered };
}

const get = (cookie: string | undefined, over: Partial<CheckInput> = {}) =>
	grants.check({
		cookie,
		host: HOST,
		method: "GET",
		secFetchSite: "same-origin",
		upgrade: false,
		...over,
	});

const denied = (r: ReturnType<ServiceGrants["check"]>) =>
	r.ok ? "ok" : r.reason;

describe("tickets", () => {
	test("a ticket works once; the second use is unknown", () => {
		const issued = grants.issueTicket("s1", now + HOUR, "aaaaaaaaaaaa");
		expect(issued?.host).toBe(HOST);
		expect(grants.enter(issued?.ticket ?? "", HOST).ok).toBe(true);
		expect(grants.enter(issued?.ticket ?? "", HOST)).toEqual({
			ok: false,
			reason: "unknown-ticket",
		});
	});

	test("a ticket expires after 30 s", () => {
		const issued = grants.issueTicket("s1", now + HOUR, "aaaaaaaaaaaa");
		now += 30_001;
		expect(grants.enter(issued?.ticket ?? "", HOST)).toEqual({
			ok: false,
			reason: "expired-ticket",
		});
		// and an expired ticket is gone, not merely refused
		expect(grants.count("s1").tickets).toBe(0);
	});

	test("a ticket tried on another host is dead, also on the right host afterwards", () => {
		const issued = grants.issueTicket("s1", now + HOUR, "aaaaaaaaaaaa");
		expect(
			grants.enter(issued?.ticket ?? "", "other.lab.example.test"),
		).toEqual({ ok: false, reason: "wrong-host" });
		expect(grants.enter(issued?.ticket ?? "", HOST)).toEqual({
			ok: false,
			reason: "unknown-ticket",
		});
	});

	test("an unknown or malformed ticket is unknown", () => {
		for (const t of ["", "x", "A".repeat(43), "../etc"])
			expect(grants.enter(t, HOST)).toEqual({
				ok: false,
				reason: "unknown-ticket",
			});
	});

	test("the session must still be live when the ticket is used", () => {
		const issued = grants.issueTicket("s1", now + HOUR, "aaaaaaaaaaaa");
		live.delete("s1");
		expect(grants.enter(issued?.ticket ?? "", HOST)).toEqual({
			ok: false,
			reason: "session-ended",
		});
	});

	test("the route must still be a desktop-only route on that host when the ticket is used", () => {
		let issued = grants.issueTicket("s1", now + HOUR, "aaaaaaaaaaaa");
		routes = [route({ auth: "none" })];
		expect(grants.enter(issued?.ticket ?? "", HOST)).toEqual({
			ok: false,
			reason: "route-not-neo",
		});
		routes = [route()];
		issued = grants.issueTicket("s1", now + HOUR, "aaaaaaaaaaaa");
		routes = [];
		expect(grants.enter(issued?.ticket ?? "", HOST)).toEqual({
			ok: false,
			reason: "route-gone",
		});
		// a renamed route is another host: the ticket's host no longer matches
		routes = [route()];
		issued = grants.issueTicket("s1", now + HOUR, "aaaaaaaaaaaa");
		routes = [route({ label: "renamed" })];
		expect(grants.enter(issued?.ticket ?? "", HOST).ok).toBe(false);
	});

	test("no ticket for a route that is not desktop-only, does not exist, or without gateway names", () => {
		routes = [route({ auth: "none" })];
		expect(
			grants.issueTicket("s1", now + HOUR, "aaaaaaaaaaaa"),
		).toBeUndefined();
		routes = [route()];
		expect(
			grants.issueTicket("s1", now + HOUR, "bbbbbbbbbbbb"),
		).toBeUndefined();
		const noNames = new ServiceGrants({
			clock: () => now,
			routes: () => routes,
			names: () => null,
			isLive: () => true,
		});
		expect(
			noNames.issueTicket("s1", now + HOUR, "aaaaaaaaaaaa"),
		).toBeUndefined();
	});

	test("at most 16 open tickets per session; the oldest goes", () => {
		const first = grants.issueTicket("s1", now + HOUR, "aaaaaaaaaaaa");
		for (let i = 0; i < 16; i++)
			grants.issueTicket("s1", now + HOUR, "aaaaaaaaaaaa");
		expect(grants.count("s1").tickets).toBe(16);
		expect(grants.enter(first?.ticket ?? "", HOST).ok).toBe(false);
		// another session is not affected
		grants.issueTicket("s2", now + HOUR, "aaaaaaaaaaaa");
		expect(grants.count("s2").tickets).toBe(1);
	});

	test("tickets are 32 random bytes", () => {
		const a = grants.issueTicket("s1", now + HOUR, "aaaaaaaaaaaa");
		const b = grants.issueTicket("s1", now + HOUR, "aaaaaaaaaaaa");
		expect(a?.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(a?.ticket).not.toBe(b?.ticket);
	});
});

describe("grants", () => {
	test("a grant allows a same-origin request of its own host", () => {
		const { cookie } = signIn();
		expect(get(cookie)).toEqual({ ok: true });
	});

	test("a grant lasts min(session end, 12 h) and the cookie's Max-Age says so", () => {
		const long = signIn("s1", now + 30 * 24 * HOUR);
		expect(long.maxAgeS).toBe(12 * 3600);
		const short = signIn("s1", now + 5 * 60_000);
		expect(short.maxAgeS).toBe(300);
		expect(GRANT_MAX_MS).toBe(12 * HOUR);
		now += 5 * 60_000;
		expect(denied(get(short.cookie))).toBe("expired");
		expect(get(long.cookie)).toEqual({ ok: true });
		now += 12 * HOUR;
		expect(denied(get(long.cookie))).toBe("expired");
	});

	test("an expired grant is gone and the browser's cookie is cleared", () => {
		const { cookie } = signIn();
		now += 12 * HOUR;
		const r = get(cookie);
		expect(r).toMatchObject({
			ok: false,
			reason: "expired",
			status: 401,
			clearCookie: true,
		});
		expect(grants.count("s1").grants).toBe(0);
	});

	test("no cookie, other cookies only, an empty grant, an unknown grant: 401", () => {
		expect(get(undefined)).toMatchObject({ reason: "no-grant", status: 401 });
		expect(get("a=1; b=2")).toMatchObject({ reason: "no-grant", status: 401 });
		expect(get("__Host-neo_svc=")).toMatchObject({
			reason: "no-grant",
			status: 401,
		});
		expect(get("__Host-neo_svc=nope")).toMatchObject({
			reason: "unknown-grant",
			status: 401,
			clearCookie: true,
		});
	});

	test("look-alike cookie names are not the grant", () => {
		const { cookie } = signIn();
		const value = cookie.split("=")[1];
		for (const c of [
			`__Host-neo_svc_x=${value}`,
			`x__Host-neo_svc=${value}`,
			`__host-neo_svc=${value}`,
			`__Host-neo_svc =${value}`,
			`"__Host-neo_svc=${value}"`,
		])
			expect(denied(get(c))).toMatch(/no-grant|unknown-grant/);
	});

	test("the grant cookie twice is ambiguous and a denial, even with the right one in it", () => {
		const { cookie } = signIn();
		expect(get(`${cookie}; ${cookie}`)).toMatchObject({
			reason: "duplicate-grant",
			status: 401,
		});
		expect(get(`${cookie}; __Host-neo_svc=other`)).toMatchObject({
			reason: "duplicate-grant",
		});
	});

	test("the grant is bound to its host (also with a sibling's host name)", () => {
		const { cookie } = signIn();
		routes = [
			route(),
			route({
				id: "bbbbbbbbbbbb",
				label: "other",
				owner: { kind: "stack", id: "o" },
			}),
		];
		expect(denied(get(cookie, { host: "other.lab.example.test" }))).toBe(
			"wrong-host",
		);
		expect(
			denied(get(cookie, { host: "notes.lab.example.test.evil.test" })),
		).toBe("wrong-host");
	});

	test("a session that ended denies the very next request, also when it comes back it stays dead", () => {
		const { cookie } = signIn();
		live.delete("s1");
		expect(get(cookie)).toMatchObject({
			reason: "session-ended",
			status: 401,
			clearCookie: true,
		});
		live.add("s1");
		expect(denied(get(cookie))).toBe("unknown-grant");
	});

	test("a route switched to none denies at once and stays dead after switching back", () => {
		const { cookie } = signIn();
		routes = [route({ auth: "none" })];
		expect(get(cookie)).toMatchObject({
			reason: "route-not-neo",
			status: 401,
			clearCookie: true,
		});
		routes = [route()];
		expect(denied(get(cookie))).toBe("unknown-grant");
	});

	test("a deleted route denies; a renamed route (another host) denies", () => {
		let { cookie } = signIn();
		routes = [];
		expect(denied(get(cookie))).toBe("route-gone");
		routes = [route()];
		({ cookie } = signIn());
		routes = [route({ label: "renamed" })];
		expect(denied(get(cookie))).toBe("route-not-neo");
	});

	test("revokeSession drops a session's grants and tickets and no one else's", () => {
		const a = signIn("s1");
		const b = signIn("s2");
		grants.issueTicket("s1", now + HOUR, "aaaaaaaaaaaa");
		grants.revokeSession("s1");
		expect(grants.count("s1")).toEqual({ tickets: 0, grants: 0 });
		expect(denied(get(a.cookie))).toBe("unknown-grant");
		expect(get(b.cookie)).toEqual({ ok: true });
	});

	test("revokeRoute drops the grants of a route", () => {
		const { cookie } = signIn();
		grants.revokeRoute("aaaaaaaaaaaa");
		expect(denied(get(cookie))).toBe("unknown-grant");
	});

	test("at most 32 grants per session; the oldest goes", () => {
		const first = signIn();
		for (let i = 0; i < 32; i++) signIn();
		expect(grants.count("s1").grants).toBe(32);
		expect(denied(get(first.cookie))).toBe("unknown-grant");
	});

	test("a grant is not valid after a restart (state is in memory): a new instance knows nothing", () => {
		const { cookie } = signIn();
		const restarted = new ServiceGrants({
			clock: () => now,
			routes: () => routes,
			names: () => NAMES,
			isLive: () => true,
		});
		expect(
			restarted.check({
				cookie,
				host: HOST,
				method: "GET",
				secFetchSite: "same-origin",
				upgrade: false,
			}),
		).toMatchObject({ reason: "unknown-grant", status: 401 });
	});
});

describe("the fetch-metadata gate", () => {
	let cookie: string;
	beforeEach(() => {
		cookie = signIn().cookie;
	});

	test("safe methods: same-origin, none and navigations pass", () => {
		for (const method of ["GET", "HEAD"]) {
			expect(get(cookie, { method, secFetchSite: "same-origin" }).ok).toBe(
				true,
			);
			expect(get(cookie, { method, secFetchSite: "none" }).ok).toBe(true);
			// a navigation from a sibling passes: the framing header, not this gate, stops the sibling from showing it
			expect(
				get(cookie, {
					method,
					secFetchSite: "same-site",
					secFetchMode: "navigate",
				}).ok,
			).toBe(true);
			expect(
				get(cookie, {
					method,
					secFetchSite: "cross-site",
					secFetchMode: "navigate",
				}).ok,
			).toBe(true);
		}
	});

	test("safe methods: same-site and cross-site subresource requests are 403", () => {
		for (const secFetchSite of ["same-site", "cross-site"])
			for (const secFetchMode of ["cors", "no-cors", "websocket", undefined])
				expect(get(cookie, { secFetchSite, secFetchMode })).toMatchObject({
					ok: false,
					reason: "fetch-metadata",
					status: 403,
					clearCookie: false,
				});
	});

	test("safe methods: no fetch metadata at all is 403 (an old browser, or a script)", () => {
		expect(get(cookie, { secFetchSite: undefined })).toMatchObject({
			reason: "fetch-metadata",
			status: 403,
		});
		expect(
			get(cookie, { secFetchSite: undefined, origin: `https://${HOST}` }),
		).toMatchObject({ reason: "fetch-metadata", status: 403 });
	});

	test("unsafe methods need same-origin; same-site and cross-site are 403, none is not enough", () => {
		for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
			expect(get(cookie, { method, secFetchSite: "same-origin" }).ok).toBe(
				true,
			);
			for (const secFetchSite of ["same-site", "cross-site", "none"])
				expect(get(cookie, { method, secFetchSite })).toMatchObject({
					reason: "fetch-metadata-unsafe",
					status: 403,
				});
			// even a navigation (a form POST from a sibling)
			expect(
				get(cookie, {
					method,
					secFetchSite: "same-site",
					secFetchMode: "navigate",
				}),
			).toMatchObject({ reason: "fetch-metadata-unsafe", status: 403 });
		}
	});

	test("unsafe methods without fetch metadata fall back to the Origin: the app's own passes, anything else is 403", () => {
		const post = (origin: string | undefined) =>
			get(cookie, { method: "POST", secFetchSite: undefined, origin });
		expect(post(`https://${HOST}`).ok).toBe(true);
		for (const origin of [
			undefined,
			"https://other.lab.example.test",
			"https://neo.lab.example.test",
			"http://notes.lab.example.test",
			`https://${HOST}:8443`,
			`https://${HOST}.evil.test`,
			"null",
		])
			expect(post(origin)).toMatchObject({
				reason: "fetch-metadata-unsafe",
				status: 403,
			});
	});

	test("websocket upgrades are unsafe whatever the method: same-origin only", () => {
		expect(get(cookie, { upgrade: true, secFetchSite: "same-origin" }).ok).toBe(
			true,
		);
		for (const secFetchSite of ["same-site", "cross-site", "none"])
			expect(
				get(cookie, { upgrade: true, secFetchSite, secFetchMode: "websocket" }),
			).toMatchObject({ reason: "fetch-metadata-unsafe", status: 403 });
		// a navigation-looking upgrade is still an upgrade
		expect(
			get(cookie, {
				upgrade: true,
				secFetchSite: "same-site",
				secFetchMode: "navigate",
			}),
		).toMatchObject({ reason: "fetch-metadata-unsafe" });
		// without fetch metadata: the Origin
		expect(
			get(cookie, {
				upgrade: true,
				secFetchSite: undefined,
				origin: `https://${HOST}`,
			}).ok,
		).toBe(true);
		expect(
			get(cookie, {
				upgrade: true,
				secFetchSite: undefined,
				origin: "https://evil.example.test",
			}),
		).toMatchObject({ reason: "fetch-metadata-unsafe" });
		expect(
			get(cookie, { upgrade: true, secFetchSite: undefined }),
		).toMatchObject({ reason: "fetch-metadata-unsafe" });
	});

	test("the gate does not clear a valid grant (a sibling cannot log the owner out of an app)", () => {
		expect(get(cookie, { secFetchSite: "cross-site" }).ok).toBe(false);
		expect(get(cookie)).toEqual({ ok: true });
	});

	test("a lower-case or unknown method is not safe", () => {
		expect(
			get(cookie, { method: "get", secFetchSite: "same-site" }),
		).toMatchObject({
			reason: "fetch-metadata-unsafe",
		});
		expect(
			get(cookie, { method: "", secFetchSite: "same-origin" }),
		).toMatchObject({
			reason: "bad-request",
			status: 403,
		});
		expect(
			get(cookie, { method: "G;T", secFetchSite: "same-origin" }),
		).toMatchObject({
			reason: "bad-request",
		});
		expect(
			get(cookie, { host: "", secFetchSite: "same-origin" }),
		).toMatchObject({
			reason: "bad-request",
		});
	});

	test("the order: a bad grant is a 401 even when the fetch metadata is also bad", () => {
		expect(
			get("__Host-neo_svc=nope", { secFetchSite: "cross-site" }),
		).toMatchObject({ status: 401, reason: "unknown-grant" });
	});
});
