import { ownerRefOf, ownerSlotOf } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { buildCaddyConfig } from "../gateway/caddy-config.js";
import { forgetOtherNeod, markOtherNeod } from "../gateway/other-neod.js";
import { APP, APP2, createWorld } from "./test-harness.js";

// An address is open only through a route that was built for what is at that host now. Caddy may hold an older
// configuration (a load it refused, one that is late, one neod did not see confirmed): the route it holds says what it
// was built for, and neod compares.

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

let world: Awaited<ReturnType<typeof createWorld>>;
beforeEach(async () => {
	world = await createWorld(cleanup);
});

const page = (host: string, path = "/albums") => `https://${host}${path}`;
type Visitor = ReturnType<Awaited<ReturnType<typeof createWorld>>["browser"]>;

/** To the app and, where neod asks first, through the click to the app. */
async function visit(browser: Visitor, url: string) {
	const first = await browser.go(url);
	if (first.app || first.status !== 200) return first;
	return browser.go(browser.link(first, "Continue as owner with neod"));
}

/** A browser that is signed in at both apps and gets in. */
async function inside() {
	const browser = world.browser();
	for (const host of [APP, APP2])
		expect(
			(await visit(browser, page(host))).status,
			`signed in at ${host}`,
		).toBe(200);
	return browser;
}

/** What a signed-in browser, an open path and a visitor from the home network get at this host. */
async function reach(
	browser: Awaited<ReturnType<typeof inside>>,
	host: string,
): Promise<number[]> {
	const stranger = world.browser({ signedIn: false });
	return [
		(await browser.request(page(host))).status,
		(await stranger.request(page(host, "/open/feed"))).status,
		(await stranger.request(page(host))).status,
	];
}

const OPEN_AND_HOME = {
	tellApp: false,
	skipLan: true,
	openPaths: ["/open/*"],
};
const ALL_IN = [200, 200, 200];
const NOBODY = [503, 503, 503];

describe("an address Caddy holds an older route for", () => {
	beforeEach(() => {
		world.setPolicy("immich", OPEN_AND_HOME);
		world.setPolicy("grafana", OPEN_AND_HOME);
	});

	test("moved, and the load refused: nobody gets in until Caddy has the new route", async () => {
		const browser = await inside();
		expect(await reach(browser, APP)).toEqual(ALL_IN);
		world.holdCaddy();
		world.move("immich", { port: 3001 });
		expect(await reach(browser, APP)).toEqual(NOBODY);
		// the other address is not touched by it
		expect(await reach(browser, APP2)).toEqual(ALL_IN);
		world.loadCaddy();
		expect((await visit(browser, page(APP))).status).toBe(200);
		expect(await reach(browser, APP)).toEqual(ALL_IN);
	});

	test("marked as another neod, or no longer: held until Caddy has the new route", async () => {
		const browser = await inside();
		const owner = world.routes().find((r) => r.label === "immich")?.owner;
		if (!owner) throw new Error("no address");
		world.holdCaddy();
		markOtherNeod(world.db, 1, owner, "neo.lab2.example.test");
		expect(await reach(browser, APP)).toEqual(NOBODY);
		expect(await reach(browser, APP2)).toEqual(ALL_IN);
		world.loadCaddy();
		expect(await reach(browser, APP)).toEqual(ALL_IN);
		world.holdCaddy();
		forgetOtherNeod(
			world.db,
			owner.kind,
			ownerRefOf(owner),
			ownerSlotOf(owner),
		);
		expect(await reach(browser, APP)).toEqual(NOBODY);
		world.loadCaddy();
		expect(await reach(browser, APP)).toEqual(ALL_IN);
	});

	test("another address for the same app, with no new id, is held as well", async () => {
		const browser = await inside();
		world.holdCaddy();
		world.move("immich", { host: "192.168.1.51" }, { newId: false });
		expect(await reach(browser, APP)).toEqual(NOBODY);
		world.loadCaddy();
		expect(await reach(browser, APP)).toEqual(ALL_IN);
	});

	test("moved there and back without a load: the old route does not match the new id", async () => {
		const browser = await inside();
		world.holdCaddy();
		world.move("immich", { port: 3001 });
		world.move("immich", { port: 3000 });
		expect(await reach(browser, APP)).toEqual(NOBODY);
		world.loadCaddy();
		expect((await visit(browser, page(APP))).status).toBe(200);
	});

	test("Caddy ahead of what neod has (a change neod took back) is held too", async () => {
		const browser = await inside();
		world.move("immich", { port: 3001 }, { newId: false });
		world.holdCaddy();
		world.move("immich", { port: 3000 }, { newId: false });
		expect(await reach(browser, APP)).toEqual(NOBODY);
		world.loadCaddy();
		expect(await reach(browser, APP)).toEqual(ALL_IN);
	});

	test("another app took the name, and the load refused: its open path and the home network reach nothing", async () => {
		const browser = await inside();
		world.holdCaddy();
		world.drop("immich");
		world.rename("grafana", "immich");
		// Caddy still sends this host to the app that had it
		expect(await reach(browser, APP)).toEqual(NOBODY);
		world.loadCaddy();
		const after = world.browser();
		expect((await visit(after, page(APP))).status).toBe(200);
		expect(await reach(after, APP)).toEqual(ALL_IN);
	});

	test("what a visitor writes for the route is gone before the route writes its own", async () => {
		await inside();
		/** The route of the app as Caddy is given it, in the order it works. */
		const route = (audienceOf: () => string | null) =>
			JSON.stringify(
				(
					buildCaddyConfig({
						names: { base: "example.net", sub: "lab" },
						listen: { lan: "192.168.1.20", tailscale: null },
						panelPort: 8080,
						routes: world.routes(),
						issuer: "internal",
						acmeCa: "staging",
						tokenFile: "/var/lib/neo-gateway/caddy/cf-dns-token",
						adminSocket: "unix//run/neo-caddy/admin.sock|0660",
						storageRoot: "/var/lib/neo-caddy/data",
						svcAuthSocket: "/run/neo/svc-auth.sock",
						appLogin: { socket: "/run/neo/app-login.sock" },
						audienceOf,
					}) as any
				).apps.http.servers.internal.routes.find(
					(r: any) => r.match?.[0]?.host?.[0] === APP,
				),
			);
		const said = route(() => "an-id");
		const removed = said.indexOf('"X-Neo-*"');
		expect(removed).toBeGreaterThan(-1);
		expect(said.indexOf('"X-Neo-Leads-To":["an-id.')).toBeGreaterThan(removed);
		// with nothing to say, the name is still taken off the question
		expect(route(() => null)).toContain('"delete":["X-Neo-Leads-To"]');
	});

	test("after a start of neod a right configuration still works, without a new load", async () => {
		const browser = await inside();
		world.holdCaddy();
		await world.restart();
		expect((await visit(browser, page(APP))).status).toBe(200);
	});
});
