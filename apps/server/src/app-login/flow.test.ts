import { eq } from "drizzle-orm";
import { createLocalJWKSet, jwtVerify } from "jose";
import { afterEach, describe, expect, test } from "vitest";
import { createTokenService } from "../api-tokens/service.js";
import {
	appGrant,
	appPerson,
	audit,
	publicHostname,
	session,
} from "../db/schema.js";
import { CHECK_PATH } from "../gateway/caddy-config.js";
import { CODE_TTL_MS } from "./codes.js";
import { PASS_TYPE } from "./pass.js";
import { PAGE_STYLE, STYLE_SOURCE } from "./style.js";
import {
	APP,
	APP2,
	type Browser,
	createWorld,
	HOME_IP,
	LOGIN,
	PANEL,
	TAILNET_IP,
} from "./test-harness.js";

// Signing in to apps, from the first page view to the app and back, with the attacks on the way.

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});
const world = () => createWorld(cleanup);

const appUrl = (path = "/", host = APP) => `https://${host}${path}`;
const grantOf = (b: Browser, host = APP) => b.cookies(host)["__Host-neo_svc"];
const WHO = {
	"remote-user": "sam",
	"remote-email": "sam@example.com",
	"remote-name": "sam",
	"remote-groups": "owner",
};

/** The whole first sign-in: the app, the page that asks, the click, the app. */
async function signInTo(browser: Browser, url = appUrl()) {
	const first = await browser.go(url);
	if (first.app) return first;
	return browser.go(browser.link(first, "Continue as owner with neod"));
}

/** Follows redirects until the next address matches, and answers that address without asking for it. */
async function goUntil(browser: Browser, url: string, part: string) {
	let at = url;
	for (let hop = 0; hop < 10; hop++) {
		const answer = await browser.request(at, { site: "same-site" });
		const location = String(answer.headers.location ?? "");
		// the page that asks is shown on the first visit only; it is clicked through
		const next = location
			? new URL(location, at).href
			: browser.link(answer, "Continue as owner with neod");
		at = next;
		if (at.includes(part)) return at;
	}
	throw new Error(`never reached ${part}`);
}

/** The sign-in of a browser up to (not including) the address that holds `part`. */
const upTo = (browser: Browser, part: string, url = appUrl()) =>
	goUntil(browser, url, part);

describe("the owner opens an app in a normal tab", () => {
	test("is asked once, goes to the panel and back, and arrives at exactly the page asked for", async () => {
		const w = await world();
		const browser = w.browser();
		const deep = appUrl(`/albums/7?q=${"a".repeat(3000)}&x=%C3%A4&y=1+2`);
		const asked = await browser.go(deep);
		expect(asked.status).toBe(200);
		expect(new URL(asked.url).host).toBe(LOGIN);
		expect(asked.body).toContain("Sign in to open Immich");
		expect(asked.body).toContain(APP);

		const done = await browser.go(
			browser.link(asked, "Continue as owner with neod"),
		);
		expect(done.url).toBe(deep);
		expect(done.app).toEqual(WHO);
		expect(
			done.trail.map((u) => `${new URL(u).host}${new URL(u).pathname}`),
		).toEqual([
			`${LOGIN}/continue`,
			`${PANEL}/app-login/confirm`,
			`${LOGIN}/back`,
			`${APP}/.well-known/neo-login/callback`,
			`${APP}/albums/7`,
		]);
	});

	test("the app after that without a redirect, the next app without a click", async () => {
		const w = await world();
		const browser = w.browser();
		await signInTo(browser);
		const again = await browser.go(appUrl("/photos"));
		expect(again.trail).toHaveLength(1);
		expect(again.app).toEqual(WHO);
		const second = await browser.go(appUrl("/d/1", APP2));
		expect(second.app).toEqual(WHO);
		expect(second.url).toBe(appUrl("/d/1", APP2));
	});

	test("keeps no sign-in of the owner on the sign-in host, and every cookie is host-only", async () => {
		const w = await world();
		const browser = w.browser();
		await signInTo(browser);
		expect(Object.keys(browser.cookies(LOGIN))).toEqual(["__Host-neo_way"]);
		for (const { line } of browser.setCookies) {
			expect(line).toMatch(/^__Host-neo_/);
			expect(line).toContain("; Path=/;");
			expect(line).toContain("; Secure;");
			expect(line).toContain("; HttpOnly;");
			expect(line).toContain("SameSite=Lax");
			expect(line).not.toMatch(/Domain=/i);
		}
		expect(browser.cookies(APP)["__Host-neo_svc"]).toBeDefined();
		// what was only needed on the way is gone
		expect(Object.keys(browser.cookies(APP)).sort()).toEqual([
			"__Host-neo_round",
			"__Host-neo_svc",
		]);
		const before = browser.cookies(LOGIN)["__Host-neo_way"];
		w.db.update(session).set({ revokedAt: w.clock.now }).run();
		const after = await browser.go(appUrl());
		expect(before).toBe("owner");
		expect(after.app).toBeUndefined();
		expect(after.body).toContain("Sign in to neod first");
	});

	test("two apps opened at the same moment both arrive where they wanted to go", async () => {
		const w = await world();
		const browser = w.browser();
		const a = await browser.go(appUrl("/a"));
		const b = await browser.go(appUrl("/b", APP2));
		const aPanel = await goUntil(
			browser,
			browser.link(a, "Continue as owner with neod"),
			"/app-login/confirm",
		);
		const bPanel = await goUntil(
			browser,
			browser.link(b, "Continue as owner with neod"),
			"/app-login/confirm",
		);
		expect((await browser.go(aPanel)).url).toBe(appUrl("/a"));
		expect((await browser.go(bPanel)).url).toBe(appUrl("/b", APP2));
	});

	test("the same app in two tabs at once: both arrive", async () => {
		const w = await world();
		const browser = w.browser();
		const a = await browser.go(appUrl("/a"));
		const b = await browser.go(appUrl("/b"));
		const aBack = await goUntil(
			browser,
			browser.link(a, "Continue as owner with neod"),
			"/back",
		);
		const bBack = await goUntil(
			browser,
			browser.link(b, "Continue as owner with neod"),
			"/back",
		);
		expect((await browser.go(aBack)).url).toBe(appUrl("/a"));
		expect((await browser.go(bBack)).url).toBe(appUrl("/b"));
	});

	test("a path that would lead elsewhere leads to the app's front page", async () => {
		const w = await world();
		const browser = w.browser();
		const done = await signInTo(browser, `https://${APP}//evil.example.com/x`);
		expect(done.url).toBe(appUrl("/"));
		for (const url of done.trail)
			expect([APP, LOGIN, PANEL]).toContain(new URL(url).host);
	});

	test("an open app goes on working after a restart of neod", async () => {
		const w = await world();
		const browser = w.browser();
		await signInTo(browser);
		await w.restart();
		const after = await browser.go(appUrl("/x"));
		expect(after.trail).toHaveLength(1);
		expect(after.app).toEqual(WHO);
	});

	test("a restart in the middle of a sign-in ends it; opening the app again works", async () => {
		const w = await world();
		const browser = w.browser();
		for (const stop of [
			"/continue",
			"/app-login/confirm",
			"/back",
			"callback",
		]) {
			const b = w.browser();
			const asked = await b.go(appUrl("/x"));
			const link = b.link(asked, "Continue as owner with neod");
			const next = stop === "/continue" ? link : await goUntil(b, link, stop);
			await w.restart();
			const lost = await b.go(next);
			expect(lost.app, stop).toBeUndefined();
			expect(lost.body, stop).toContain("This sign-in link has expired");
			expect(grantOf(b), stop).toBeUndefined();
			expect((await signInTo(b, appUrl("/x"))).app, stop).toEqual(WHO);
		}
		expect(browser).toBeDefined();
	});
});

describe("a link somebody else made", () => {
	/** A browser that is half way through its own sign-in: what it holds must not help the other's link. */
	async function busy(browser: Browser) {
		const asked = await browser.go(appUrl("/mine"));
		return browser.link(asked, "Continue as owner with neod");
	}
	const finishes = async (browser: Browser, link: string) =>
		expect((await browser.go(link)).url).toBe(appUrl("/mine"));

	for (const stop of ["/continue", "/app-login/confirm"])
		test(`a sign-in started by somebody else and handed to the owner at ${stop} gives nobody the app`, async () => {
			const w = await world();
			const attacker = w.browser({ signedIn: false, ip: "192.168.1.66" });
			const victim = w.browser();
			const mine = await busy(victim);
			const asked = await attacker.go(appUrl("/theirs"));
			const start = attacker.link(asked, "Continue as owner with neod");
			const link =
				stop === "/continue" ? start : await goUntil(attacker, start, stop);
			const result = await victim.go(link);
			expect(result.app).toBeUndefined();
			expect(grantOf(victim)).toBeUndefined();
			expect(grantOf(attacker)).toBeUndefined();
			// whatever addresses the victim's browser passed are dead for the attacker too
			for (const url of result.trail.slice(1))
				expect((await attacker.go(url)).app, url).toBeUndefined();
			expect(grantOf(attacker)).toBeUndefined();
			await finishes(victim, mine);
		});

	for (const stop of ["/back", "/.well-known/neo-login/callback"])
		test(`somebody's own sign-in handed to the owner at ${stop} does not sign the owner in as them`, async () => {
			const w = await world();
			const other = w.browser({ ip: "192.168.1.66" });
			const victim = w.browser();
			const mine = await busy(victim);
			const link = await upTo(other, stop);
			const result = await victim.go(link);
			expect(result.app).toBeUndefined();
			expect(result.status).toBe(400);
			expect(grantOf(victim)).toBeUndefined();
			// shown once in the wrong browser, the address is used up
			expect((await other.go(link)).app).toBeUndefined();
			expect(grantOf(other)).toBeUndefined();
			await finishes(victim, mine);
		});

	test("a panel link sent to a browser that is not signed in to the panel gives no code", async () => {
		const w = await world();
		const attacker = w.browser({ signedIn: false, ip: "192.168.1.66" });
		const guest = w.browser({ signedIn: false });
		const link = await upTo(attacker, "/app-login/confirm");
		const result = await guest.go(link);
		expect(result.status).toBe(200);
		expect(result.body).toContain("Sign in to neod first");
		expect(result.trail).toHaveLength(1);
	});
});

describe("a code", () => {
	test("works once: the addresses of a sign-in are dead afterwards", async () => {
		const w = await world();
		const browser = w.browser();
		const asked = await browser.go(appUrl());
		const done = await browser.go(
			browser.link(asked, "Continue as owner with neod"),
		);
		const grant = grantOf(browser);
		for (const url of done.trail.filter((u) =>
			/\/back|callback/.test(new URL(u).pathname),
		)) {
			const again = await browser.request(url);
			expect(again.status, url).toBe(400);
		}
		expect(grantOf(browser)).toBe(grant);
		expect(w.db.select().from(appGrant).all()).toHaveLength(1);
	});

	test("ten arrivals at the same moment make one grant", async () => {
		const w = await world();
		const browser = w.browser();
		const link = await upTo(browser, "callback");
		const all = await Promise.all(
			Array.from({ length: 10 }, () => browser.request(link)),
		);
		expect(all.filter((r) => r.status === 303)).toHaveLength(1);
		expect(w.db.select().from(appGrant).all()).toHaveLength(1);
	});

	for (const stop of ["/back", "callback"])
		test(`is dead after 60 seconds (${stop})`, async () => {
			const w = await world();
			const browser = w.browser();
			const link = await upTo(browser, stop);
			w.clock.now += CODE_TTL_MS + 1;
			const result = await browser.go(link);
			expect(result.app).toBeUndefined();
			expect(result.body).toContain("This sign-in link has expired");
			expect(grantOf(browser)).toBeUndefined();
		});

	test("of one app does not work for another", async () => {
		const w = await world();
		const browser = w.browser();
		const immich = new URL(await upTo(browser, "callback"));
		const grafana = new URL(await upTo(browser, "callback", appUrl("/", APP2)));
		const swapped = new URL(grafana);
		swapped.searchParams.set("code", immich.searchParams.get("code") as string);
		const result = await browser.go(swapped.href);
		expect(result.app).toBeUndefined();
		expect(grantOf(browser, APP2)).toBeUndefined();
		expect(w.db.select().from(appGrant).all()).toEqual([]);
	});

	test("of one app's callback presented at another app's host does not work", async () => {
		const w = await world();
		const browser = w.browser();
		const link = new URL(await upTo(browser, "callback"));
		link.host = APP2;
		const result = await browser.go(link.href);
		expect(result.app).toBeUndefined();
		expect(grantOf(browser, APP2)).toBeUndefined();
	});

	test("of the panel is not one of the app, and the other way round", async () => {
		const w = await world();
		const browser = w.browser();
		const back = new URL(await upTo(browser, "/back"));
		const callback = new URL(
			await upTo(browser, "callback", appUrl("/", APP2)),
		);
		const asApp = new URL(callback);
		asApp.searchParams.set("code", back.searchParams.get("code") as string);
		expect((await browser.go(asApp.href)).app).toBeUndefined();
		const asPanel = new URL(await upTo(browser, "/back"));
		asPanel.searchParams.set(
			"code",
			callback.searchParams.get("code") as string,
		);
		expect((await browser.go(asPanel.href)).app).toBeUndefined();
		expect(w.db.select().from(appGrant).all()).toEqual([]);
	});

	for (const stop of ["/back", "callback"])
		test(`dies with the panel session it came from (${stop})`, async () => {
			const w = await world();
			const browser = w.browser();
			const link = await upTo(browser, stop);
			w.db.update(session).set({ revokedAt: w.clock.now }).run();
			// a new sign-in at the panel does not bring the old code back
			w.signIn(browser);
			const result = await browser.go(link);
			expect(result.app).toBeUndefined();
			expect(grantOf(browser)).toBeUndefined();
		});

	test("counts from the network it was made on only", async () => {
		const w = await world();
		const browser = w.browser();
		const link = await upTo(browser, "callback");
		browser.ip = TAILNET_IP;
		const result = await browser.go(link);
		expect(result.app).toBeUndefined();
		expect(grantOf(browser)).toBeUndefined();
	});
});

describe("addresses and state", () => {
	test("a callback without a state, without a code or with made-up ones gives nothing", async () => {
		const w = await world();
		const browser = w.browser();
		const base = appUrl("/.well-known/neo-login/callback");
		for (const query of [
			"",
			"?code=x",
			"?state=y",
			`?state=${"A".repeat(43)}&code=${"B".repeat(43)}`,
			"?state=a&state=b&code=c",
		]) {
			const result = await browser.go(`${base}${query}`);
			expect(result.status, query).toBe(400);
			expect(grantOf(browser), query).toBeUndefined();
		}
	});

	test("an unknown pending sign-in at the sign-in host: a page, never a redirect", async () => {
		const w = await world();
		const browser = w.browser();
		browser.set(LOGIN, "__Host-neo_way", "owner");
		for (const path of [
			"/start",
			`/start?app=${"A".repeat(43)}`,
			`/continue?app=${"A".repeat(43)}`,
			`/back?hop=${"A".repeat(43)}&code=${"B".repeat(43)}`,
			"/start?app=a&app=b",
		]) {
			const result = await browser.request(`https://${LOGIN}${path}`);
			expect(result.status, path).toBe(400);
			expect(result.headers.location, path).toBeUndefined();
		}
	});

	test("no address in a query decides where anybody is sent", async () => {
		const w = await world();
		const browser = w.browser();
		const evil = [
			"https://evil.example.com/",
			`https://user@${APP}/`,
			`https://${APP}:444/`,
			`https://${APP}./`,
			`https://${APP.toUpperCase()}/`,
		];
		for (const target of evil) {
			const b = w.browser();
			const asked = await b.go(appUrl("/x"));
			const link = new URL(b.link(asked, "Continue as owner with neod"));
			for (const name of ["redirect_uri", "next", "return", "host"])
				link.searchParams.set(name, target);
			const panel = new URL(await goUntil(b, link.href, "/app-login/confirm"));
			expect([panel.host, [...panel.searchParams.keys()]]).toEqual([
				PANEL,
				["hop"],
			]);
			panel.searchParams.set("redirect_uri", target);
			const back = new URL(await goUntil(b, panel.href, "/back"));
			expect(back.host).toBe(LOGIN);
			back.searchParams.set("redirect_uri", target);
			const done = await b.go(back.href);
			expect(done.url).toBe(appUrl("/x"));
			for (const url of done.trail)
				expect([APP, LOGIN, PANEL]).toContain(new URL(url).host);
		}
		expect(browser).toBeDefined();
	});

	test("a host that is not exactly the app's is not the app", async () => {
		const w = await world();
		for (const host of [`${APP}.`, "nothing.lab.example.net"]) {
			const answer = await w.doors.listener.inject({
				url: CHECK_PATH,
				headers: {
					"x-neo-listener": "svc-auth",
					"x-forwarded-host": host,
					"x-forwarded-method": "GET",
					"x-forwarded-upgrade": "",
					"x-forwarded-for": HOME_IP,
					"x-neo-uri": "/",
					"sec-fetch-mode": "navigate",
					"sec-fetch-dest": "document",
				},
			});
			expect(answer.statusCode, host).not.toBe(204);
			expect(answer.headers.location, host).toBeUndefined();
		}
	});
});

describe("every request is checked anew", () => {
	const signedIn = async () => {
		const w = await world();
		const browser = w.browser();
		await signInTo(browser);
		await signInTo(browser, appUrl("/", APP2));
		return { w, browser };
	};
	const opens = async (browser: Browser, url = appUrl()) =>
		(await browser.request(url)).app !== undefined;

	test("a grant of one app used at another is refused", async () => {
		const { browser } = await signedIn();
		browser.set(APP2, "__Host-neo_svc", grantOf(browser) as string);
		expect(await opens(browser, appUrl("/", APP2))).toBe(false);
	});

	test("a made-up or planted cookie opens nothing and is replaced", async () => {
		const w = await world();
		const browser = w.browser();
		const planted = "A".repeat(43);
		browser.set(APP, "__Host-neo_svc", planted);
		browser.set(LOGIN, "__Host-neo_way", "owner");
		const done = await browser.go(appUrl());
		expect(done.app).toEqual(WHO);
		expect(grantOf(browser)).not.toBe(planted);
	});

	test("the panel session ended: the next request is not the app, and no other sign-in of the browser is left", async () => {
		const { w, browser } = await signedIn();
		w.db.update(session).set({ revokedAt: w.clock.now }).run();
		expect(await opens(browser)).toBe(false);
		expect(await opens(browser, appUrl("/", APP2))).toBe(false);
		const again = await browser.go(appUrl());
		expect(again.body).toContain("Sign in to neod first");
	});

	test("a grant whose row another process removed", async () => {
		const { w, browser } = await signedIn();
		w.db.delete(appGrant).run();
		expect(await opens(browser)).toBe(false);
	});

	test("another network: a page that says so, then a new sign-in, and no loop", async () => {
		const { w, browser } = await signedIn();
		browser.ip = TAILNET_IP;
		const moved = await browser.go(appUrl("/x"));
		expect(moved.status).toBe(200);
		expect(moved.body).toContain("You are on a different network");
		const panelAsks = await browser.go(
			browser.link(moved, "Continue as owner with neod"),
		);
		expect(panelAsks.body).toContain("Sign in to neod first");
		w.signIn(browser);
		const done = await browser.go(browser.link(panelAsks, "Continue"));
		expect(done.url).toBe(appUrl("/x"));
		expect(done.app).toEqual(WHO);
	});

	test("switched off and on again, the app's sign-in starts anew", async () => {
		const w = await world();
		const browser = w.browser();
		await signInTo(browser);
		w.setEnabled("immich", false);
		expect((await browser.request(appUrl())).app).toBeUndefined();
		w.setEnabled("immich", true);
		expect((await browser.request(appUrl())).app).toBeUndefined();
		expect(w.db.select().from(appGrant).all()).toEqual([]);
	});

	test("an address switched to desktop-only ends the tabs", async () => {
		const { w, browser } = await signedIn();
		w.setAuth("immich", "neo");
		expect(await opens(browser)).toBe(false);
		const again = await browser.request(appUrl());
		expect(again.status).toBe(401);
		expect(again.headers.location).toBeUndefined();
	});

	test("a grant made under another address's rules does not count", async () => {
		const { w, browser } = await signedIn();
		w.db.update(appGrant).set({ clientId: w.clients.grafana }).run();
		expect(await opens(browser)).toBe(false);
	});

	test("an address without its rules of sign-in stays closed", async () => {
		const { w, browser } = await signedIn();
		w.db.run("UPDATE app_client SET enabled = 0");
		const answer = await browser.request(appUrl());
		expect(answer.status).toBe(403);
		expect(answer.app).toBeUndefined();
	});

	test("a rule of passkeys set later closes the open tab until the session has one", async () => {
		const { w, browser } = await signedIn();
		w.setPolicy("immich", { require: "passkey" });
		const closed = await browser.go(appUrl("/x"));
		expect(closed.app).toBeUndefined();
		expect(closed.status).toBe(403);
		expect(closed.body).toContain("Immich asks for a passkey");
		w.db.update(session).set({ passkeyAt: w.clock.now }).run();
		const done = await browser.go(appUrl("/x"));
		expect(done.app).toEqual(WHO);
	});

	test("the passkey rule holds for a grant of the neod desktop too", async () => {
		const w = await world();
		w.setPolicy("immich", { require: "passkey" });
		const browser = w.browser();
		const made = w.db.select().from(session).get();
		const ticket = w.doors.grants.issueTicket(
			made?.id as string,
			w.clock.now + 60_000,
			"loginroute00",
		);
		await browser.go(
			appUrl(`/.well-known/neo-desktop/enter?t=${ticket?.ticket}&next=/`),
		);
		expect(grantOf(browser)).toBeDefined();
		expect((await browser.request(appUrl())).app).toBeUndefined();
		// inside the desktop's frame the page says what is missing, and does not ask the panel for another ticket
		const framed = await browser.request(appUrl(), {
			headers: { "sec-fetch-dest": "iframe" },
		});
		expect(framed.status).toBe(403);
		expect(framed.body).toContain("sign in with your passkey");
		expect(framed.body).not.toContain("neo-svc-auth");
		expect(framed.body).not.toContain("<a ");
		w.db.update(session).set({ passkeyAt: w.clock.now }).run();
		expect((await browser.request(appUrl())).app).toEqual(WHO);
	});
});

describe("who passes, and what the app is told", () => {
	test("an app that is not told gets no name", async () => {
		const w = await world();
		w.setPolicy("immich", { tellApp: false });
		expect((await signInTo(w.browser())).app).toEqual({});
	});

	test("a direct port added later: the signed-in owner is told why, and the app is not reached", async () => {
		const w = await world();
		const browser = w.browser();
		expect((await signInTo(browser)).app).toEqual(WHO);
		w.addPort("immich");
		const refused = await browser.request(appUrl());
		expect(refused.status).toBe(403);
		expect(refused.app).toBeUndefined();
		expect(refused.body).toContain("Immich was not opened");
		expect(refused.body).toContain("direct port (8000)");
		// whoever is not signed in learns nothing of it
		const other = await w.browser({ signedIn: false }).go(appUrl());
		expect(other.body).not.toContain("direct port");
		// an open path passes for them as for anybody, without a name
		w.setPolicy("immich", { openPaths: ["/api/*"] });
		expect((await browser.request(appUrl("/api/x"))).app).toEqual({});
		expect((await browser.request(appUrl())).status).toBe(403);
		// nothing is named any more, so the app opens again
		w.setPolicy("immich", { tellApp: false });
		expect((await browser.request(appUrl())).app).toEqual({});
	});

	test("no sign-in from home: passes without a name on the LAN only", async () => {
		const w = await world();
		w.setPolicy("immich", { tellApp: false, skipLan: true });
		const home = w.browser({ signedIn: false });
		expect((await home.request(appUrl())).app).toEqual({});
		const away = w.browser({ signedIn: false, ip: TAILNET_IP });
		expect((await away.request(appUrl())).app).toBeUndefined();
	});

	test("being at home lets no page of another site ask for the app", async () => {
		const w = await world();
		w.setPolicy("immich", { tellApp: false, skipLan: true });
		const home = w.browser({ signedIn: false });
		const passes = async (
			headers: Record<string, string>,
			method = "GET",
		): Promise<boolean> =>
			(await home.request(appUrl("/x"), { method, headers })).app !== undefined;
		const own = `https://${APP}`;
		const asset = { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
		for (const site of ["cross-site", "same-site"]) {
			expect(await passes({ ...asset, "sec-fetch-site": site }), site).toBe(
				false,
			);
			// going there is no request of that page's own
			expect(await passes({ "sec-fetch-site": site }), site).toBe(true);
		}
		expect(
			await passes({ "sec-fetch-site": "same-origin", origin: own }, "POST"),
		).toBe(true);
		for (const origin of ["https://other.example.net", "null"])
			expect(await passes({ origin }, "POST"), origin).toBe(false);
		// a program that says nothing of the kind goes on working
		const silent = {
			"sec-fetch-mode": "",
			"sec-fetch-dest": "",
			"sec-fetch-site": "",
		};
		expect(await passes(silent)).toBe(true);
		expect(await passes(silent, "POST")).toBe(true);
	});

	test("an open path passes without a sign-in and without a name; with a sign-in the name is told", async () => {
		const w = await world();
		w.setPolicy("immich", { openPaths: ["/api/*", "/ping"] });
		const stranger = w.browser({ signedIn: false, ip: TAILNET_IP });
		for (const path of ["/api/a/b?x=/admin", "/api/", "/ping", "/ping?y=1"])
			expect((await stranger.request(appUrl(path))).app, path).toEqual({});
		const browser = w.browser();
		await signInTo(browser);
		expect((await browser.request(appUrl("/api/me"))).app).toEqual(WHO);
	});

	test("an open path is exactly that path: no way out of it", async () => {
		const w = await world();
		w.setPolicy("immich", { openPaths: ["/api/*", "/ping"] });
		const stranger = w.browser({ signedIn: false });
		const send = async (uri: string) =>
			(
				await w.doors.listener.inject({
					url: CHECK_PATH,
					headers: {
						"x-neo-listener": "svc-auth",
						"x-forwarded-host": APP,
						"x-forwarded-method": "GET",
						"x-forwarded-upgrade": "",
						"x-forwarded-for": HOME_IP,
						"x-neo-leads-to": w.saysAt(APP) ?? "",
						"x-neo-uri": uri,
					},
				})
			).statusCode;
		expect(await send("/api/x")).toBe(204);
		for (const uri of [
			"/api",
			"/apix",
			"/API/x",
			"/api/../admin",
			"/api/%2e%2e/admin",
			"/api/..%2fadmin",
			"/api/..;/admin",
			"/api//x",
			"/api/.",
			"/api\\..\\admin",
			"//api/x",
			"/admin?/api/",
			"/ping/x",
			"/pingx",
		])
			expect(await send(uri), uri).toBe(401);
		expect(stranger).toBeDefined();
	});

	test("only the address that neod's configuration wrote opens a path", async () => {
		const w = await world();
		w.setPolicy("immich", { openPaths: ["/", "/api/*"] });
		const ask = async (url: string, extra: Record<string, string>) =>
			(
				await w.doors.listener.inject({
					url,
					headers: {
						"x-neo-listener": "svc-auth",
						"x-forwarded-host": APP,
						"x-forwarded-method": "GET",
						"x-forwarded-upgrade": "",
						"x-forwarded-for": HOME_IP,
						"x-neo-leads-to": w.saysAt(APP) ?? "",
						...extra,
					},
				})
			).statusCode;
		expect(await ask(CHECK_PATH, { "x-neo-uri": "/api/x" })).toBe(204);
		// no address, and one under a name a request of its own could carry
		expect(await ask(CHECK_PATH, {})).toBe(401);
		expect(await ask(CHECK_PATH, { "x-forwarded-uri": "/api/x" })).toBe(401);
		expect(await ask("/check", { "x-neo-uri": "/api/x" })).toBe(401);
		expect(await ask("/check", { "x-forwarded-uri": "/" })).toBe(401);
	});
});

describe("what is not a page view", () => {
	test("requests of a page, assets and websockets get 401 and no pending sign-in", async () => {
		const w = await world();
		const browser = w.browser();
		const answers = [
			await browser.request(appUrl("/api"), {
				headers: { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" },
			}),
			await browser.request(appUrl("/x.js"), {
				headers: { "sec-fetch-mode": "no-cors", "sec-fetch-dest": "script" },
			}),
			await browser.request(appUrl("/ws"), {
				headers: {
					"sec-fetch-mode": "websocket",
					"sec-fetch-dest": "empty",
					upgrade: "websocket",
				},
			}),
			await browser.request(appUrl("/form"), { method: "POST" }),
			await browser.request(appUrl("/curl"), {
				headers: {
					"sec-fetch-mode": "",
					"sec-fetch-dest": "",
					accept: "*/*",
				},
			}),
		];
		for (const answer of answers) {
			expect(answer.status).toBe(401);
			expect(answer.headers.location).toBeUndefined();
			expect(answer.body).toBe("Sign in to neod again: reload the page.");
		}
		expect(browser.setCookies).toEqual([]);
	});

	test("a browser with no fetch metadata at all is told so at once, and no sign-in is started", async () => {
		const w = await world();
		const browser = w.browser();
		const answer = await browser.request(appUrl("/x"), {
			headers: {
				"sec-fetch-mode": "",
				"sec-fetch-dest": "",
				"sec-fetch-site": "",
			},
		});
		expect(answer.status).toBe(403);
		expect(answer.body).toContain("sends no fetch metadata");
		expect(answer.headers.location).toBeUndefined();
		expect(browser.setCookies).toEqual([]);
	});

	test("a page view that says where it is from, though not how, is sent on", async () => {
		const w = await world();
		const answer = await w.browser().request(appUrl("/x"), {
			headers: { "sec-fetch-mode": "", "sec-fetch-dest": "" },
		});
		expect(answer.status).toBe(302);
		expect(String(answer.headers.location)).toContain(
			`https://${LOGIN}/start?`,
		);
	});

	test("inside a frame stays the page that asks the neod desktop for a ticket", async () => {
		const w = await world();
		const answer = await w.browser().request(appUrl("/x"), {
			headers: { "sec-fetch-dest": "iframe" },
		});
		expect(answer.status).toBe(401);
		expect(answer.headers.location).toBeUndefined();
		expect(answer.body).toContain('type:"neo-svc-auth"');
		// the panel is a sibling of the app: its frame is not a foreign one
		const desktop = await w.browser().request(appUrl("/x"), {
			headers: { "sec-fetch-dest": "iframe" },
			site: "same-site",
		});
		expect(desktop.body).toContain('type:"neo-svc-auth"');
		expect(String(desktop.headers["content-security-policy"])).not.toContain(
			"frame-ancestors *",
		);
	});

	test("a foreign frame gets a page with a link out of it, and no cookie", async () => {
		const w = await world();
		const answer = await w.browser().request(appUrl("/x?a=1"), {
			headers: { "sec-fetch-dest": "iframe" },
			site: "cross-site",
		});
		expect(answer.status).toBe(403);
		expect(answer.body).toContain("You are not signed in");
		expect(answer.body).toContain(
			`href="https://${APP}/x?a=1" target="_blank"`,
		);
		expect(answer.body.match(/<a /g)).toHaveLength(1);
		expect(answer.body).not.toContain("<script");
		expect(answer.headers["set-cookie"]).toBeUndefined();
		expect(answer.headers["content-security-policy"]).toBe(
			`default-src 'none'; style-src ${STYLE_SOURCE}; style-src-attr 'unsafe-inline'; frame-ancestors *`,
		);
	});

	test("a page of an app's host may carry the one stylesheet", async () => {
		const w = await world();
		const stranger = w.browser({ signedIn: false });
		await stranger.go(appUrl());
		const out = await stranger.request(appUrl("/.well-known/neo-login/logout"));
		expect(out.body).toContain(`<style>${PAGE_STYLE}</style>`);
		expect(String(out.headers["content-security-policy"])).toContain(
			`style-src ${STYLE_SOURCE};`,
		);
		expect(out.body).toContain(`<span>${APP}</span>`);
	});
});

describe("the sign-in host", () => {
	const get = (w: Awaited<ReturnType<typeof world>>, url: string, over = {}) =>
		w.doors.signIn.inject({
			method: "GET",
			url,
			headers: {
				host: LOGIN,
				"x-neo-listener": "app-login",
				"x-forwarded-for": HOME_IP,
				"sec-fetch-mode": "navigate",
				"sec-fetch-dest": "document",
				...over,
			},
		});

	test("has its own addresses and nothing else", async () => {
		const w = await world();
		for (const url of [
			"/logout",
			"/guest",
			"/guest/invite/open",
			"/authorize",
			"/oidc/authorize",
			"/trpc/auth.login",
			"/healthz",
			"/start/x",
			"/app-login/confirm",
			"/.well-known/neo-login/callback",
		]) {
			const answer = await get(w, url);
			expect(answer.statusCode, url).toBe(404);
			expect(answer.body, url).not.toContain("<div id=");
		}
		for (const method of ["POST", "PUT", "DELETE"] as const) {
			const answer = await w.doors.signIn.inject({
				method,
				url: "/start",
				headers: { host: LOGIN, "x-neo-listener": "app-login" },
				payload: "x".repeat(5 * 1024 * 1024),
			});
			expect(answer.statusCode, method).toBeGreaterThanOrEqual(400);
			expect(answer.statusCode, method).toBeLessThan(500);
		}
	});

	test("answers its own name through the gateway only", async () => {
		const w = await world();
		expect((await get(w, "/start", { host: PANEL })).statusCode).toBe(421);
		expect(
			(await get(w, "/start", { "x-neo-listener": "svc-auth" })).statusCode,
		).toBe(403);
		const answer = await get(w, "/start", { "x-neo-listener": "" });
		expect(answer.statusCode).toBe(403);
	});

	test("every page forbids scripts, frames, caching and referrers", async () => {
		const w = await world();
		const browser = w.browser();
		const pages = [
			await browser.go(appUrl()),
			await browser.request(`https://${LOGIN}/start`),
			await browser.request(`https://${LOGIN}/nothing`),
		];
		for (const page of pages) {
			const csp = String(page.headers["content-security-policy"]);
			expect(csp).toContain("default-src 'none'");
			expect(csp).toContain("frame-ancestors 'none'");
			expect(csp).not.toContain("script-src");
			expect(page.headers["x-frame-options"]).toBe("DENY");
			expect(page.headers["referrer-policy"]).toBe("no-referrer");
			expect(page.headers["cache-control"]).toBe("no-store");
			expect(page.body).not.toContain("<script");
		}
	});

	test("sets no cookie and sends nobody anywhere for a request that is not a navigation", async () => {
		const w = await world();
		const browser = w.browser();
		const asked = await browser.go(appUrl());
		const link = browser.link(asked, "Continue as owner with neod");
		const answer = await browser.request(link, {
			headers: { "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" },
		});
		expect(answer.status).toBe(403);
		expect(answer.headers["set-cookie"]).toBeUndefined();
		expect(answer.headers.location).toBeUndefined();
	});
});

describe("the panel's side of the hop", () => {
	const confirm = async (over: Record<string, string>) => {
		const w = await world();
		const browser = w.browser();
		const link = await upTo(browser, "/app-login/confirm");
		return browser.request(link, { headers: over });
	};

	test("answers the panel's name over https, for a navigation", async () => {
		expect((await confirm({})).status).toBe(303);
		for (const over of [
			{ "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" },
		])
			expect((await confirm(over)).headers.location).toBeUndefined();
		const w = await world();
		const link = new URL(await upTo(w.browser(), "/app-login/confirm"));
		for (const headers of [
			{ host: "evil.example.com", "x-forwarded-proto": "https" },
			{ host: PANEL, "x-forwarded-proto": "http" },
			{ host: PANEL },
		]) {
			const answer = await w.doors.panel.inject({
				url: `${link.pathname}${link.search}`,
				remoteAddress: "127.0.0.1",
				headers: {
					...headers,
					"sec-fetch-mode": "navigate",
					"sec-fetch-dest": "document",
				},
			});
			expect(answer.statusCode).toBe(404);
		}
	});

	test("/oidc stays free and is a real 404", async () => {
		const w = await world();
		const browser = w.browser();
		for (const path of ["/oidc/authorize", "/oidc/token", "/oidc/"])
			expect((await browser.request(`https://${PANEL}${path}`)).status).toBe(
				404,
			);
	});
});

describe("signing out of one app", () => {
	test("ends that grant, says so, and leaves the other apps", async () => {
		const w = await world();
		const browser = w.browser();
		await signInTo(browser);
		await signInTo(browser, appUrl("/", APP2));
		const out = await browser.request(appUrl("/.well-known/neo-login/logout"));
		expect(out.status).toBe(200);
		expect(out.body).toContain("You are signed out of Immich");
		expect(grantOf(browser)).toBeUndefined();
		expect(w.db.select().from(appGrant).all()).toHaveLength(1);
		expect((await browser.request(appUrl("/", APP2))).app).toEqual(WHO);
		expect((await browser.request(appUrl())).app).toBeUndefined();
	});

	test("beside a public name behind Cloudflare Access, it does not say the sign-out ends it there", async () => {
		const w = await world();
		const browser = w.browser();
		w.db
			.insert(publicHostname)
			.values({
				id: "p1",
				kind: "machine",
				machineId: "0".repeat(32),
				hostname: "films.example.test",
				zone: "example.test",
				port: 3000,
				access: { mode: "access", emails: ["robin@example.com"] },
				createdAt: 1,
			})
			.run();
		await signInTo(browser);
		const out = await browser.request(appUrl("/.well-known/neo-login/logout"));
		expect(out.body).toContain("Signing out here does not end it there.");
	});

	test("a link somewhere else signs nobody out: it leads to a page that asks", async () => {
		const w = await world();
		const browser = w.browser();
		await signInTo(browser);
		const url = appUrl("/.well-known/neo-login/logout");
		for (const site of ["cross-site", "same-site"]) {
			const asked = await browser.request(url, { site });
			expect(asked.body, site).toContain("Sign out of Immich?");
			expect(asked.body, site).toContain(`href="${url}"`);
		}
		expect((await browser.request(appUrl())).app).toEqual(WHO);
		// the page's own link
		const out = await browser.request(url, { site: "same-origin" });
		expect(out.body).toContain("You are signed out of Immich");
	});

	test("another page's picture or script cannot sign anybody out", async () => {
		const w = await world();
		const browser = w.browser();
		await signInTo(browser);
		await browser.request(appUrl("/.well-known/neo-login/logout"), {
			headers: {
				"sec-fetch-mode": "no-cors",
				"sec-fetch-dest": "image",
				"sec-fetch-site": "same-site",
			},
		});
		expect((await browser.request(appUrl())).app).toEqual(WHO);
	});
});

describe("never an endless way", () => {
	test("a browser that does not keep the app's grant gets a page after two rounds", async () => {
		const w = await world();
		const browser = w.browser();
		browser.refuses.add("__Host-neo_svc");
		const end = await signInTo(browser);
		expect(end.body).toContain("Immich did not open");
		expect(end.trail.filter((u) => u.includes("/back"))).toHaveLength(2);
		w.clock.now += 61_000;
		browser.forget(APP, "__Host-neo_round");
		browser.refuses.clear();
		expect((await browser.go(appUrl())).app).toEqual(WHO);
	});

	test("a browser that keeps no cookie of the app gets a page at once", async () => {
		const w = await world();
		const browser = w.browser();
		browser.refuses.add("__Host-neo_login");
		const end = await signInTo(browser);
		expect(end.app).toBeUndefined();
		expect(end.status).toBe(400);
		expect(end.trail.filter((u) => u.includes("/back"))).toHaveLength(1);
	});

	test("a browser that keeps no cookie of the sign-in host is refused there", async () => {
		const w = await world();
		const browser = w.browser();
		browser.refuses.add("__Host-neo_hop");
		const end = await signInTo(browser);
		expect(end.status).toBe(400);
		expect(end.url).toContain("/back");
	});
});

describe("what is written down", () => {
	test("refusals with a reason and the app, at most one a minute, and nothing secret", async () => {
		const w = await world();
		const browser = w.browser();
		const link = await upTo(browser, "callback");
		browser.forgetAll(APP);
		for (let i = 0; i < 5; i++) await browser.go(link);
		const lines = () =>
			w.db
				.select()
				.from(audit)
				.all()
				.filter((a) => a.action.startsWith("app-login."));
		// the first use burns the sign-in, so the four after it do not know it
		expect(lines().map((l) => l.action)).toEqual([
			"app-login.refused other-browser",
			"app-login.refused unknown-state",
		]);
		expect(lines()[0]?.target).toBe(w.clients.immich);
		const written = JSON.stringify(w.db.select().from(audit).all());
		const url = new URL(link);
		for (const secret of [
			url.searchParams.get("code") as string,
			url.searchParams.get("state") as string,
		])
			expect(written).not.toContain(secret);
		w.clock.now += 61_000;
		await browser.go(link);
		expect(lines()).toHaveLength(3);
	});

	test("a sign-in is written with the app, without the cookie", async () => {
		const w = await world();
		const browser = w.browser();
		await signInTo(browser);
		const lines = w.db
			.select()
			.from(audit)
			.all()
			.filter((a) => a.action === "app-login.signed-in");
		expect(lines).toHaveLength(1);
		expect(lines[0]?.target).toBe(w.clients.immich);
		expect(JSON.stringify(lines)).not.toContain(grantOf(browser));
		expect(
			w.db.select().from(appGrant).where(eq(appGrant.kind, "login")).all(),
		).toHaveLength(1);
	});
});

describe("the public keys", () => {
	const JWKS = "/.well-known/jwks.json";

	test("are served on the sign-in host to anyone who asks, as public keys only", async () => {
		const w = await world();
		const answer = await w
			.browser({ signedIn: false })
			.request(`https://${LOGIN}${JWKS}`);
		expect(answer.status).toBe(200);
		expect(String(answer.headers["content-type"])).toMatch(
			/^application\/json/,
		);
		expect(answer.headers["set-cookie"]).toBeUndefined();
		const { keys } = JSON.parse(answer.body);
		expect(keys).toHaveLength(1);
		expect(keys[0]).not.toHaveProperty("d");
		expect(keys).toEqual(w.passKeys.published().keys);
	});

	test("are served nowhere else", async () => {
		const w = await world();
		const browser = w.browser();
		const panel = await browser.request(`https://${PANEL}${JWKS}`);
		expect(panel.status === 200 && panel.body.includes('"keys"')).toBe(false);
		const app = await browser.request(appUrl(JWKS));
		expect(app.body).not.toContain('"keys"');
		expect(app.status).toBe(302);
	});

	test("need the sign-in host's name", async () => {
		const w = await world();
		const answer = await w.doors.signIn.inject({
			url: JWKS,
			headers: {
				host: "other.lab.example.net",
				"x-neo-listener": "app-login",
			},
		});
		expect(answer.statusCode).toBe(421);
	});
});

describe("the signed pass", () => {
	type World = Awaited<ReturnType<typeof world>>;
	/** As the app at `audience` checks it. */
	const verify = (w: World, pass: string | undefined, audience: string) =>
		jwtVerify(pass ?? "", createLocalJWKSet(w.passKeys.published()), {
			issuer: `https://${LOGIN}`,
			audience,
			typ: PASS_TYPE,
			algorithms: ["ES256"],
			currentDate: new Date(w.clock.now),
		});

	test("arrives with the headers, for this app", async () => {
		const w = await world();
		const done = await signInTo(w.browser());
		expect(done.app).toEqual(WHO);
		const { payload } = await verify(w, done.pass, w.clients.immich);
		const owner = w.db
			.select()
			.from(appPerson)
			.where(eq(appPerson.kind, "owner"))
			.get();
		expect(payload.sub).toBe(owner?.id);
		expect(payload.email).toBe(done.app?.["remote-email"]);
		expect(payload.preferred_username).toBe("sam");
	});

	test("differs per app", async () => {
		const w = await world();
		const browser = w.browser();
		await signInTo(browser);
		const other = await browser.go(appUrl("/", APP2));
		await expect(
			verify(w, other.pass, w.clients.grafana),
		).resolves.toBeDefined();
		await expect(verify(w, other.pass, w.clients.immich)).rejects.toMatchObject(
			{ claim: "aud" },
		);
	});

	test("none when the app is not to be told", async () => {
		const w = await world();
		w.setPolicy("immich", { tellApp: false });
		const done = await signInTo(w.browser());
		expect(done.app).toEqual({});
		expect(done.pass).toBeUndefined();
	});

	test("none on an open path without a sign-in, one there for the owner who is signed in", async () => {
		const w = await world();
		w.setPolicy("immich", { openPaths: ["/api/*"] });
		const unknown = await w
			.browser({ signedIn: false })
			.request(appUrl("/api/x"));
		expect(unknown.app).toEqual({});
		expect(unknown.pass).toBeUndefined();
		const browser = w.browser();
		await signInTo(browser);
		const known = await browser.request(appUrl("/api/x"));
		await expect(
			verify(w, known.pass, w.clients.immich),
		).resolves.toBeDefined();
	});

	test("none while a direct port holds the identity back", async () => {
		const w = await world();
		const browser = w.browser();
		expect((await signInTo(browser)).pass).toBeDefined();
		w.addPort("immich");
		const refused = await browser.request(appUrl());
		expect(refused.status).toBe(403);
		expect(refused.pass).toBeUndefined();
		w.setPolicy("immich", { openPaths: ["/api/*"] });
		const open = await browser.request(appUrl("/api/x"));
		expect(open.app).toEqual({});
		expect(open.pass).toBeUndefined();
	});

	test("without the vault key the app still opens, with the headers and no pass", async () => {
		const w = await createWorld(cleanup, { vaultKey: false });
		const done = await signInTo(w.browser());
		expect(done.status).toBe(200);
		expect(done.app).toEqual(WHO);
		expect(done.pass).toBeUndefined();
		expect(
			w.db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
		).toContain("app-login.pass-missing");
	});

	test("a line about it that cannot be written does not close the app", async () => {
		const w = await createWorld(cleanup, { vaultKey: false });
		const browser = w.browser();
		await signInTo(browser);
		// the next request is due a line again, and the database refuses it
		w.clock.now += 61_000;
		w.db.$client.exec(
			"create trigger audit_full before insert on audit begin select raise(abort, 'full'); end",
		);
		const got = await browser.request(appUrl());
		expect(got.status).toBe(200);
		expect(got.app).toEqual(WHO);
	});

	test("neod takes its pass nowhere", async () => {
		const w = await world();
		const { pass = "" } = await signInTo(w.browser());
		expect(pass).not.toBe("");

		// as the cookie of the app's host
		const atApp = w.browser({ signedIn: false });
		atApp.set(APP, "__Host-neo_svc", pass);
		const refused = await atApp.request(appUrl());
		expect(refused.app).toBeUndefined();
		expect(refused.status).toBe(302);

		// as a session of the panel
		expect(w.auth.validate(`__Host-neo_session=${pass}`, "lan")).toBeNull();
		const atPanel = w.browser({ signedIn: false });
		const confirm = await upTo(atPanel, "/app-login/confirm");
		atPanel.set(PANEL, "neo_session", pass);
		atPanel.set(PANEL, "__Host-neo_session", pass);
		const answer = await atPanel.request(confirm, { site: "same-site" });
		expect(answer.status).toBe(200);
		expect(answer.body).toContain("Sign in to neod first");
		expect(answer.headers.location).toBeUndefined();

		// as an API token
		expect(
			createTokenService(w.db, () => w.clock.now).authenticate(pass),
		).toBeNull();
	});
});
