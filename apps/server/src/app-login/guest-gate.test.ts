import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { decodeJwt } from "jose";
import { afterEach, describe, expect, test } from "vitest";
import { appGrant, appPasskey } from "../db/schema.js";
import { markOtherNeod } from "../gateway/other-neod.js";
import {
	APP,
	APP2,
	type Browser,
	createWorld,
	HOME_IP,
	LOGIN,
	TAILNET_IP,
} from "./test-harness.js";

// The gate with guests: what a guest's grant opens, and what takes it away at the next request.

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

const URL_APP = `https://${APP}/`;
const by = { actor: "owner" };

async function setUp(apps: Array<"immich" | "grafana"> = ["immich"]) {
	const world = await createWorld(cleanup);
	const browser = world.browser({ signedIn: false });
	const robin = world.guest("robin", apps, browser);
	return { world, browser, robin };
}

/** The status and, when the app was reached, who it was told. */
const asked = async (browser: Browser, url = URL_APP) => {
	const answer = await browser.request(url);
	return { status: answer.status, app: answer.app, answer };
};

describe("an address Caddy holds an older route for", () => {
	test("lets a guest nowhere: signed in, on an open path or from home, until the new route is loaded", async () => {
		const { world, browser, robin } = await setUp();
		world.grantTo(browser, robin, "immich");
		world.setPolicy("immich", {
			openPaths: ["/api/*"],
			skipLan: true,
			// without a sign-in there is nobody to name, so an app that skips it is told nobody
			tellApp: false,
		});
		const stranger = world.browser({ signedIn: false });
		const reach = async () => [
			(await browser.request(URL_APP)).status,
			(await browser.request(`${URL_APP}api/ping`)).status,
			(await stranger.request(URL_APP)).status,
		];
		expect(await reach()).toEqual([200, 200, 200]);

		world.holdCaddy();
		// the same app at another network address: its id, and with it the guest's grant and right, stay
		world.move("immich", { host: "192.168.1.51" }, { newId: false });
		expect(await reach()).toEqual([503, 503, 503]);

		world.loadCaddy();
		expect(await reach()).toEqual([200, 200, 200]);
	});
});

describe("a guest at an address marked as another neod", () => {
	test("gets through only when given it, and is told nothing of this neod's sign-in", async () => {
		const { world, browser, robin } = await setUp([]);
		const owner = world.routes().find((r) => r.label === "immich")?.owner;
		if (!owner) throw new Error("no address");
		markOtherNeod(world.db, 1, owner, "neo.lab2.example.test");
		world.loadCaddy();
		world.grantTo(browser, robin, "immich");
		const refused = await asked(browser);
		expect(refused.status).toBe(403);
		expect(refused.app).toBeUndefined();

		world.give(robin, "immich");
		const answer = await browser.request(URL_APP);
		expect(answer.status).toBe(200);
		// the address was set to tell who signed in before it was marked, and still says so
		expect(answer.app).toEqual({});
		expect(answer.pass).toBeUndefined();
	});
});

describe("a guest at an app", () => {
	test("a guest with the app gets in under their own name", async () => {
		const { world, browser, robin } = await setUp();
		world.grantTo(browser, robin, "immich");
		const answer = await browser.request(URL_APP);
		expect(answer.status).toBe(200);
		expect(answer.app).toEqual({
			"remote-user": "robin",
			"remote-email": "robin@example.com",
			"remote-name": "robin",
			"remote-groups": "guest",
		});
		expect(decodeJwt(answer.pass ?? "")).toMatchObject({
			sub: robin.id,
			groups: ["guest"],
			preferred_username: "robin",
			aud: [world.clients.immich],
		});
	});

	test("a guest without it is told so, and nothing reaches the app", async () => {
		const { world, browser, robin } = await setUp([]);
		world.grantTo(browser, robin, "immich");
		const page = await browser.request(URL_APP);
		expect(page.status).toBe(403);
		expect(page.headers.location).toBeUndefined();
		expect(page.app).toBeUndefined();
		expect(page.body).toContain("This app is not shared with you.");
		expect(browser.link(page, "Sign out")).toBe(
			`https://${APP}/.well-known/neo-login/logout`,
		);
		const fetched = await browser.request(URL_APP, {
			headers: { "sec-fetch-mode": "cors", "sec-fetch-site": "same-origin" },
		});
		expect(fetched.status).toBe(403);
		expect(fetched.app).toBeUndefined();
		expect(fetched.body).not.toContain("<html");
	});

	test("an app that is told nobody asks for the right all the same", async () => {
		const { world, browser, robin } = await setUp([]);
		world.setPolicy("immich", { tellApp: false });
		world.grantTo(browser, robin, "immich");
		expect((await asked(browser)).status).toBe(403);
		world.give(robin, "immich");
		expect(await asked(browser)).toMatchObject({ status: 200, app: {} });
	});

	test("an open path passes anybody, and names nobody for a guest without the app", async () => {
		const { world, browser, robin } = await setUp([]);
		world.setPolicy("immich", { openPaths: ["/api/*"] });
		world.grantTo(browser, robin, "immich");
		const answer = await browser.request(`https://${APP}/api/ping`);
		expect(answer).toMatchObject({ status: 200, app: {} });
		expect(answer.pass).toBeUndefined();
	});

	test("taking the app away works at the next request, giving it back too", async () => {
		const { world, browser, robin } = await setUp();
		world.grantTo(browser, robin, "immich");
		expect((await asked(browser)).status).toBe(200);
		world.take(robin, "immich");
		expect((await asked(browser)).status).toBe(403);
		world.give(robin, "immich");
		expect((await asked(browser)).status).toBe(200);
	});

	test.each([
		["switched off", "switchOff"],
		["removed", "remove"],
		["signed out everywhere", "signOutEverywhere"],
	] as const)("%s ends it at the next request", async (_name, call) => {
		const { world, browser, robin } = await setUp();
		world.grantTo(browser, robin, "immich");
		expect((await asked(browser)).status).toBe(200);
		world.guests[call](robin.id, by);
		const after = await browser.request(URL_APP);
		expect(after.app).toBeUndefined();
		// sent to sign in like somebody with no grant at all
		expect(after.status).toBe(302);
	});

	test("a removed passkey ends it at the next request", async () => {
		const { world, browser, robin } = await setUp();
		world.grantTo(browser, robin, "immich");
		world.db.delete(appPasskey).where(eq(appPasskey.id, robin.passkeyId)).run();
		const after = await browser.request(URL_APP);
		expect(after.app).toBeUndefined();
		expect(after.status).toBe(302);
	});

	test("switched off by hand in the database alone ends it too", async () => {
		const { world, browser, robin } = await setUp();
		world.grantTo(browser, robin, "immich");
		world.setState(robin, "off");
		expect((await asked(browser)).app).toBeUndefined();
	});

	test("an address that asks for a passkey takes a guest", async () => {
		const { world, browser, robin } = await setUp();
		world.setPolicy("immich", { require: "passkey" });
		world.grantTo(browser, robin, "immich");
		expect((await asked(browser)).status).toBe(200);
	});

	test("a desktop-only address never does", async () => {
		const { world, browser, robin } = await setUp();
		world.grantTo(browser, robin, "immich");
		world.setAuth("immich", "neo");
		expect((await asked(browser)).status).toBe(401);
		expect(world.db.select().from(appGrant).all()).toEqual([]);
	});

	test("a guest is not opened to an app with a direct port, and no port is named", async () => {
		const { world, browser, robin } = await setUp();
		world.grantTo(browser, robin, "immich");
		world.addPort("immich");
		const page = await browser.request(URL_APP);
		expect(page.status).toBe(403);
		expect(page.app).toBeUndefined();
		expect(page.body).toContain("Ask the person who invited you.");
		expect(page.body).not.toMatch(/8000|direct port/i);
	});

	test("on another host and from another network the grant is nothing", async () => {
		const { world, browser, robin } = await setUp(["immich", "grafana"]);
		const grant = world.grantTo(browser, robin, "immich");
		browser.set(APP2, "__Host-neo_svc", grant);
		expect((await asked(browser, `https://${APP2}/`)).app).toBeUndefined();
		browser.ip = TAILNET_IP;
		expect((await asked(browser)).app).toBeUndefined();
		browser.ip = HOME_IP;
		expect((await asked(browser)).status).toBe(200);
	});

	test("the owner's session table is never asked about a guest", async () => {
		const { world, browser, robin } = await setUp();
		world.grantTo(browser, robin, "immich");
		await asked(browser);
		world.take(robin, "immich");
		await asked(browser);
		expect(world.ownerAskedAbout).not.toContain(robin.sessionId);
	});

	test("a row with both sessions, or with neither, is no grant", async () => {
		const { world, browser, robin } = await setUp();
		const owner = world.browser();
		const ownerSession = world.signIn(owner);
		world.grantTo(browser, robin, "immich");
		world.db.update(appGrant).set({ sessionId: ownerSession }).run();
		expect((await asked(browser)).app).toBeUndefined();
		world.db
			.update(appGrant)
			.set({ sessionId: null, guestSessionId: null })
			.run();
		expect((await asked(browser)).app).toBeUndefined();
	});

	test("a grant whose person is not the one of its sign-in is no grant", async () => {
		const { world, browser, robin } = await setUp();
		const other = world.guest("kim", ["immich"], browser);
		world.grantTo(browser, robin, "immich");
		world.db.update(appGrant).set({ guestSessionId: other.sessionId }).run();
		expect((await asked(browser)).app).toBeUndefined();
		const owner = world.browser();
		const mine = world.signIn(owner);
		world.db
			.update(appGrant)
			.set({ sessionId: mine, guestSessionId: null, id: randomUUID() })
			.run();
		expect((await asked(browser)).app).toBeUndefined();
	});

	test("signing out of one app leaves the guest's sign-in", async () => {
		const { world, browser, robin } = await setUp();
		world.grantTo(browser, robin, "immich");
		await browser.request(`https://${APP}/.well-known/neo-login/logout`);
		expect(world.db.select().from(appGrant).all()).toEqual([]);
		expect(browser.cookies(LOGIN)["__Host-neo_guest"]).toBeDefined();
	});
});
