import { randomBytes } from "node:crypto";
import {
	DEFAULT_LOGIN_POLICY,
	type GatewayRoute,
	type RouteUpstream,
	repoUrl,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { createLocalJWKSet, jwtVerify } from "jose";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeCloudflare,
	type IssueJwtInput,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import {
	CloudflareService,
	type CloudflareServiceOptions,
} from "../cloudflare/service.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import {
	appPerson,
	appPublic,
	audit,
	publicHostname,
	stack,
	stackExposure,
} from "../db/schema.js";
import { createServiceAuthApp } from "../desktop/listener.js";
import { SVC_AUTH_LISTENER } from "../gateway/caddy-config.js";
import { publicLeadsTo } from "../gateway/leads-to.js";
import { SecretStore } from "../secrets/store.js";
import { saveClient } from "./clients.js";
import { createGuests } from "./guests.js";
import { createPassKeys, type PassKeys } from "./keys.js";
import { PASS_TYPE, signPass } from "./pass.js";
import { createPublicGate } from "./public-gate.js";
import { publicRouteId } from "./public-names.js";

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const BASE = "example.test";
const HOST = `music.${BASE}`;
const STACK = "stack000001a";
const OWN_AUD = "a1b2".repeat(8);

let fake: FakeCloudflare;
let db: Db;
let svc: CloudflareService;
let keys: PassKeys;
let now: number;
let name: { id: string };
let aud: string;
let routes: GatewayRoute[];
let cloudflare: CloudflareService | undefined;
const cleanup: Array<() => unknown> = [];

beforeEach(async () => {
	now = Date.now();
	fake = await startFakeCloudflare({ zones: [BASE], tokens: { [TOKEN]: {} } });
	db = openDb(":memory:");
	runMigrations(db);
	const secrets = new SecretStore(db, randomBytes(32), () => now);
	const stacks = [{ id: STACK, name: "music", autoDeploy: { mode: "manual" } }];
	const options: CloudflareServiceOptions = {
		db,
		secrets,
		clock: () => now,
		gateway: { names: () => ({ base: BASE, sub: "lab" }) },
		refreshTunnel: async () => {},
		api: fake.api,
		certsUrl: fake.certs,
		caddyPort: 8444,
		stacks: {
			byName: (n) => stacks.find((s) => s.name === n) ?? null,
			byId: (i) => stacks.find((s) => s.id === i) ?? null,
			list: () => stacks,
		},
		services: async () => ["web"],
		sleep: async () => {},
		log: () => {},
		audit: () => {},
		onError: () => {},
	};
	svc = new CloudflareService(options);
	cloudflare = svc;
	await svc.setToken(TOKEN);
	await svc.accessDefaults({
		teamDomain: fake.team,
		sessionDuration: "24h",
		defaultEmails: ["sam@example.com"],
	});
	await svc.createTunnel("neo-host");
	name = await svc.addHostname("music", {
		label: "music",
		zone: BASE,
		service: "web",
		port: 8080,
		access: { mode: "access", emails: ["sam@example.com"] },
	});
	aud = (await svc.accessFor(name.id))?.aud as string;
	// a stack neod has deployed and whose compose file publishes no port
	db.insert(stack)
		.values({
			id: STACK,
			name: "music",
			sourceKind: "inline",
			source: {},
			tags: [],
			autoDeploy: {},
			restartPolicy: "unless-stopped",
			hooks: [],
			limits: {},
			createdAt: 1,
			updatedAt: 1,
		})
		.run();
	db.update(appPerson)
		.set({ shortName: "sam", email: "sam@example.com", updatedAt: 1 })
		.where(eq(appPerson.kind, "owner"))
		.run();
	keys = createPassKeys(db, secrets, () => now);
	routes = [];
});

afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
	svc.stop();
	await fake.close();
	db.$client.close();
});

const gate = (over: { passKeys?: PassKeys } = {}) =>
	createPublicGate({
		db,
		clock: () => now,
		passKeys: over.passKeys ?? keys,
		routes: () => routes,
		loginHost: () => `login.lab.${BASE}`,
		accessFor: async (id) => (await cloudflare?.accessFor(id)) ?? null,
		upstreamOf,
	});

/** Where a name leads now. */
const upstreamOf = (
	row: typeof publicHostname.$inferSelect,
): RouteUpstream => ({
	host: "172.30.0.2",
	port: row.port ?? 0,
	scheme: "http",
	tlsInsecure: false,
});

/** What a route for this name says of itself, written now. */
const saysAt = (host: string): string => {
	const row = db
		.select()
		.from(publicHostname)
		.where(eq(publicHostname.hostname, host))
		.get();
	return row
		? publicLeadsTo(publicRouteId(db, routes, row), upstreamOf(row))
		: "";
};

const pass = (input: Partial<IssueJwtInput> = {}) =>
	fake.issueJwt({ aud, email: "sam@example.com", ...input });

const ask = (
	headers: Record<string, string | string[]> = {},
	host = HOST,
	on = gate(),
) =>
	on.check({
		headers: { "x-neo-leads-to": saysAt(host), ...headers },
		host,
		ip: "203.0.113.5",
	});

const withPass = (input: Partial<IssueJwtInput> = {}) => ({
	"cf-access-jwt-assertion": pass(input),
});

const tell = (over: Partial<typeof appPublic.$inferInsert> = {}) => {
	const row = {
		tellApp: true,
		passAudience: OWN_AUD,
		confirmedTarget: `stack:${STACK}:web:8080`,
		...over,
	};
	db.insert(appPublic)
		.values({ hostnameId: name.id, ...row })
		.onConflictDoUpdate({ target: appPublic.hostnameId, set: row })
		.run();
};

/** A guest (the owner is never switched off or removed). */
const guest = (state: "active" | "off" | "removed") =>
	db
		.insert(appPerson)
		.values({
			id: "c".repeat(32),
			kind: "guest",
			shortName: "robin",
			email: "robin@example.com",
			state,
			createdAt: 1,
			updatedAt: 1,
		})
		.onConflictDoUpdate({ target: appPerson.id, set: { state } })
		.run();
const asGuest = () => withPass({ email: "robin@example.com" });

const reasons = () =>
	db
		.select()
		.from(audit)
		.all()
		.map((r) => r.action)
		.filter((a) => a.startsWith("app-login."));

const refused = async (
	answer: Awaited<ReturnType<typeof ask>>,
	reason: string,
) => {
	expect(answer.status).toBe(403);
	expect(Object.keys(answer.headers)).toEqual(["content-type"]);
	expect(reasons().at(-1)).toBe(`app-login.refused ${reason}`);
};

describe("what is refused", () => {
	test.each([
		["no pass at all", () => ({})],
		["only the cookie", () => ({ cookie: `CF_Authorization=${pass()}` })],
		[
			"only the e-mail header",
			() => ({ "cf-access-authenticated-user-email": "sam@example.com" }),
		],
	] as const)("%s", async (_, headers) => {
		await refused(await ask(headers()), "public-pass-missing");
	});

	test.each([
		["a key of another team", { foreignKey: true }, "bad_signature"],
		[
			"another application's audience",
			{ aud: "b".repeat(64) },
			"wrong_audience",
		],
		[
			"another team's issuer",
			{ iss: "https://other.cloudflareaccess.com" },
			"wrong_issuer",
		],
		["an expired pass", { exp: 1_000 }, "expired"],
		["HS256", { alg: "HS256" }, "bad_algorithm"],
		["a pass of another kind", { type: "org" }, "wrong_type"],
	] as const)("%s", async (_, input, code) => {
		await refused(await ask(withPass(input)), `public-pass-${code}`);
	});

	test("a pass without a signature", async () => {
		const answer = await ask(withPass({ alg: "none" }));
		expect(answer.status).toBe(403);
	});

	test("the header twice", async () => {
		await refused(
			await ask({ "cf-access-jwt-assertion": [pass(), pass()] }),
			"public-pass-missing",
		);
	});

	test("the team's keys cannot be fetched and none are kept", async () => {
		fake.setCertsDown(true);
		const fresh = new CloudflareService({
			...(svc as unknown as { o: CloudflareServiceOptions }).o,
		});
		cloudflare = fresh;
		await refused(await ask(withPass()), "public-pass-keys_unreachable");
	});

	test("the refusal page's Source link leads to the repository, not to the build that runs here", async () => {
		// as it would be handed to the gate if it took one
		const built = { version: "0.1.1-0123456" };
		const answer = await createPublicGate({
			...built,
			db,
			clock: () => now,
			passKeys: keys,
			routes: () => routes,
			loginHost: () => `login.lab.${BASE}`,
			accessFor: async () => null,
			upstreamOf,
		} as Parameters<typeof createPublicGate>[0]).check({
			headers: {},
			host: HOST,
			ip: "203.0.113.5",
		});
		expect(answer.body).toContain(`<a href="${repoUrl()}" rel="noreferrer">`);
		expect(answer.body).not.toContain("0123456");
	});

	test("no Cloudflare service", async () => {
		cloudflare = undefined;
		await refused(await ask(withPass()), "public-unready");
	});

	test.each([
		[
			"a public name without Access",
			() =>
				db
					.update(publicHostname)
					.set({ access: { mode: "public" } })
					.run(),
		],
		[
			"a name that is switched off",
			() => db.update(publicHostname).set({ enabled: false }).run(),
		],
		[
			"the name of the panel",
			() => db.update(publicHostname).set({ kind: "panel" }).run(),
		],
		[
			"the name of Drop",
			() => db.update(publicHostname).set({ kind: "drop" }).run(),
		],
		[
			"the name of the hooks",
			() => db.update(publicHostname).set({ kind: "hooks" }).run(),
		],
	] as const)("%s", async (_, change) => {
		change();
		await refused(await ask(withPass()), "public-unknown");
	});

	test("a name neod does not know", async () => {
		await refused(await ask(withPass(), `other.${BASE}`), "public-unknown");
	});

	test.each(["off", "removed"] as const)(
		"somebody who is %s, told or not",
		async (state) => {
			guest(state);
			await refused(await ask(asGuest()), "public-blocked");
			now += 61_000;
			tell();
			await refused(await ask(asGuest()), "public-blocked");
		},
	);

	// one list of people: the accounts the guests' calls write are what is asked here
	test("a guest is known by e-mail, and refused by it once switched off or removed", async () => {
		tell();
		const guests = createGuests(db, () => now);
		const { id } = guests.add(
			{ name: "Robin", email: "Robin@Example.com", shortName: "robin" },
			{},
		);
		const asRobin = () => ask(withPass({ email: "ROBIN@example.com" }));
		const known = await asRobin();
		expect(known.headers).toMatchObject({
			"remote-user": "robin",
			"remote-groups": "external",
		});
		guests.switchOff(id, {});
		await refused(await asRobin(), "public-blocked");
		guests.switchOn(id, {});
		expect((await asRobin()).status).toBe(204);
		guests.remove(id, {});
		await refused(await asRobin(), "public-blocked");
	});

	test("the pass neod signed for a guest does not stand in for Cloudflare's", async () => {
		const key = await keys.signing();
		if (!key) throw new Error("no key");
		const own = await signPass(key, {
			person: {
				id: "c".repeat(32),
				shortName: "robin",
				email: "robin@example.com",
				name: "Robin",
				groups: ["guest"],
			},
			issuer: `https://login.lab.${BASE}`,
			audience: aud,
			now,
		});
		await refused(
			await ask({ "cf-access-jwt-assertion": own }),
			"public-pass-bad_algorithm",
		);
	});

	test("no line holds an e-mail address or a pass", async () => {
		guest("off");
		const headers = asGuest();
		await ask(headers);
		await ask(withPass({ aud: "b".repeat(64) }));
		const written = JSON.stringify(db.select().from(audit).all());
		expect(written).not.toContain("robin@example.com");
		expect(written).not.toContain(headers["cf-access-jwt-assertion"]);
	});
});

describe("a route that was built for something else", () => {
	/** A 503 that names nobody and says nothing about the server. */
	const held = async (answer: Awaited<ReturnType<typeof ask>>) => {
		expect(answer.status).toBe(503);
		expect(Object.keys(answer.headers)).toEqual(["content-type"]);
		expect(answer.body).toContain("Try again in a moment.");
	};

	test("lets nobody in once the name leads elsewhere, until it is written again", async () => {
		const built = saysAt(HOST);
		db.update(publicHostname).set({ port: 9090 }).run();
		await held(await ask({ ...withPass(), "x-neo-leads-to": built }));
		expect((await ask(withPass())).status).toBe(204);
		// and back: it leads where the old route does, which is what that route dials
		db.update(publicHostname).set({ port: 8080 }).run();
		expect((await ask({ ...withPass(), "x-neo-leads-to": built })).status).toBe(
			204,
		);
	});

	test("lets nobody in when it was built for another id", async () => {
		const built = saysAt(HOST);
		// an address at home for the same service and port: the name's passes are made for its id from now on
		db.insert(stackExposure)
			.values({
				id: "music-home",
				stackId: STACK,
				label: "music",
				service: "web",
				port: 8080,
				access: { kind: "any" },
				auth: "login",
				updatedAt: 1,
			})
			.run();
		saveClient(
			db,
			1,
			{ kind: "stack", id: STACK, slot: "music-home" },
			{
				name: "Music",
				policy: DEFAULT_LOGIN_POLICY,
				enabled: true,
			},
		);
		await held(await ask({ ...withPass(), "x-neo-leads-to": built }));
		expect((await ask(withPass())).status).toBe(204);
	});

	test("lets nobody in without the header, with two, or with one neod never wrote", async () => {
		const built = saysAt(HOST);
		for (const says of [undefined, "", `${built}, ${built}`, "else.0"]) {
			await held(
				await gate().check({
					headers: {
						...withPass(),
						...(says === undefined ? {} : { "x-neo-leads-to": says }),
					},
					host: HOST,
					ip: "203.0.113.5",
				}),
			);
		}
	});

	test("lets nobody in while the name is not to be served", async () => {
		const answer = await createPublicGate({
			db,
			clock: () => now,
			passKeys: keys,
			routes: () => routes,
			loginHost: () => `login.lab.${BASE}`,
			accessFor: async (id) => (await cloudflare?.accessFor(id)) ?? null,
			upstreamOf: () => null,
		}).check({
			headers: { ...withPass(), "x-neo-leads-to": saysAt(HOST) },
			host: HOST,
			ip: "203.0.113.5",
		});
		await held(answer);
	});
});

describe("what passes", () => {
	test("with the pass and the e-mail, and nothing else where the app is not told", async () => {
		const headers = withPass();
		expect(await ask(headers)).toEqual({
			status: 204,
			headers: {
				"cf-access-jwt-assertion": headers["cf-access-jwt-assertion"],
				"cf-access-authenticated-user-email": "sam@example.com",
			},
		});
	});

	test("an e-mail neod does not know", async () => {
		const answer = await ask(withPass({ email: "new@example.org" }));
		expect(answer.status).toBe(204);
	});

	test("a service token where nothing is told, and not where it is", async () => {
		const headers = withPass({ commonName: "abc.access", email: null });
		const answer = await ask(headers);
		expect(answer).toEqual({
			status: 204,
			headers: {
				"cf-access-jwt-assertion": headers["cf-access-jwt-assertion"],
			},
		});
		tell();
		await refused(await ask(headers), "public-nobody");
	});

	test("an e-mail neod cannot pass on is nobody", async () => {
		tell();
		await refused(
			await ask(withPass({ email: "a b@example.com" })),
			"public-nobody",
		);
	});
});

describe("an app that is told", () => {
	test("gets the headers and the pass like at home, as external", async () => {
		tell();
		const answer = await ask(withPass());
		expect(answer.status).toBe(204);
		expect(answer.headers).toMatchObject({
			"remote-user": "sam",
			"remote-email": "sam@example.com",
			"remote-name": "sam",
			"remote-groups": "external",
		});
		const { payload } = await jwtVerify(
			answer.headers["x-neo-jwt-assertion"] as string,
			createLocalJWKSet(keys.published()),
			{
				issuer: `https://login.lab.${BASE}`,
				audience: OWN_AUD,
				typ: PASS_TYPE,
				currentDate: new Date(now),
			},
		);
		expect(payload).toMatchObject({ via: "cloudflare", groups: ["external"] });
	});

	test("gets the audience of the address at home that leads to the same service and port", async () => {
		db.insert(stackExposure)
			.values({
				id: "aaaaaaaaaaaa",
				stackId: STACK,
				label: "music",
				service: "web",
				port: 8080,
				access: { kind: "any" },
				auth: "login",
				updatedAt: 1,
			})
			.run();
		const home = saveClient(
			db,
			now,
			{ kind: "stack", id: STACK, slot: "aaaaaaaaaaaa" },
			{ name: "music", policy: DEFAULT_LOGIN_POLICY, enabled: true },
		);
		tell();
		const answer = await ask(withPass());
		const claims = JSON.parse(
			Buffer.from(
				(answer.headers["x-neo-jwt-assertion"] as string).split(".")[1] ?? "",
				"base64url",
			).toString(),
		);
		expect(claims.aud).toEqual([home]);
	});

	test("gets the headers without the pass when no key is to be had", async () => {
		tell();
		const none = { ...keys, signing: async () => null } as PassKeys;
		const answer = await ask(withPass(), HOST, gate({ passKeys: none }));
		expect(answer.status).toBe(204);
		expect(answer.headers["remote-user"]).toBe("sam");
		expect(answer.headers).not.toHaveProperty("x-neo-jwt-assertion");
		expect(reasons()).toContain("app-login.pass-missing");
	});

	test("is not opened while it also answers on a direct port, and the page names no port", async () => {
		tell();
		db.update(stack)
			.set({ direct: { hostPort: 9000 } as never })
			.run();
		const answer = await ask(withPass());
		await refused(answer, "public-held");
		expect(answer.body).not.toContain("9000");
	});

	test("the owner's word that nothing else reaches it counts for the service and port it was given for", async () => {
		// a release neod cannot read: only the owner can say that no other way leads to it
		db.update(stack).set({ deployedRev: 1 }).run();
		for (const confirmedTarget of [
			null,
			`stack:${STACK}:web:9000`,
			`stack:${STACK}:api:8080`,
		]) {
			tell({ confirmedTarget });
			await refused(await ask(withPass()), "public-held");
		}
		tell();
		expect((await ask(withPass())).status).toBe(204);
	});

	test("switching a person off acts at the next request", async () => {
		tell();
		const on = gate();
		guest("active");
		expect((await ask(asGuest(), HOST, on)).status).toBe(204);
		guest("off");
		expect((await ask(asGuest(), HOST, on)).status).toBe(403);
	});
});

describe("an application that was deleted", () => {
	test("refuses until it is made again, then works with the new audience", async () => {
		const old = withPass();
		const appId = db.select().from(publicHostname).get()?.accessAppId as string;
		const app = fake.apps.get(appId) as NonNullable<
			ReturnType<typeof fake.apps.get>
		>;
		const made = "0123456789abcdef0123456789abcdef";
		fake.apps.delete(appId);
		fake.apps.set(made, { ...app, id: made, aud: "e".repeat(64) });
		db.update(publicHostname).set({ accessAppId: made }).run();
		await refused(await ask(old), "public-pass-wrong_audience");
		expect((await ask(withPass({ aud: "e".repeat(64) }))).status).toBe(204);
	});
});

describe("the listener", () => {
	const listener = async () => {
		const app = await createServiceAuthApp({
			grants: {} as never,
			panelOrigins: () => [],
			audit: () => {},
			publicGate: gate(),
		});
		cleanup.push(() => app.close());
		return app;
	};
	const get = async (headers: Record<string, string>) =>
		(await listener()).inject({
			method: "GET",
			url: "/check/public",
			headers,
		});

	test("answers the check for the host Caddy says", async () => {
		const answer = await get({
			"x-neo-listener": SVC_AUTH_LISTENER,
			"x-forwarded-host": HOST,
			"x-neo-leads-to": saysAt(HOST),
			...withPass(),
		});
		expect(answer.statusCode).toBe(204);
		expect(answer.headers["cf-access-authenticated-user-email"]).toBe(
			"sam@example.com",
		);
	});

	test("refuses without a host and past Caddy", async () => {
		expect(
			(await get({ "x-neo-listener": SVC_AUTH_LISTENER, ...withPass() }))
				.statusCode,
		).toBe(403);
		expect(
			(await get({ "x-forwarded-host": HOST, ...withPass() })).statusCode,
		).toBe(403);
	});
});
