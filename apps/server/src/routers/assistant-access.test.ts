import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createMockAddresses,
	createMockCaddy,
	createMockTailscale,
	createMockUnits,
} from "@neo/host";
import {
	CONFIRM_MESSAGE,
	DEFAULT_LOGIN_POLICY,
	type LoginPolicy,
	NeoError,
	type RouteOwner,
	type RouteUpstream,
} from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { signIn } from "../../test/signin.js";
import {
	assistantLive,
	createAssistantAccess,
	judgeStack,
} from "../app-login/assistant-access.js";
import { assistantAttention } from "../app-login/attention.js";
import { saveClient, storedClient } from "../app-login/clients.js";
import { createPassKeys } from "../app-login/keys.js";
import { createAppLogin } from "../app-login/wiring.js";
import { hashPassword } from "../auth/password.js";
import { createAuth } from "../auth/sessions.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	appAssistantRequest,
	appGrant,
	audit,
	owner as ownerTable,
} from "../db/schema.js";
import { ServiceGrants } from "../desktop/grants.js";
import { createServiceAuthApp } from "../desktop/listener.js";
import type { AppReply, AppRequest } from "../gateway/app-request.js";
import { CHECK_PATH } from "../gateway/caddy-config.js";
import { markOtherNeod } from "../gateway/other-neod.js";
import { RouteStore } from "../gateway/routes.js";
import { Gateway } from "../gateway/service.js";
import { SecretStore } from "../secrets/store.js";
import { appRouter } from "./index.js";

// The Assistant and one app: only the owner's click gives the OK, and these are its bounds. The gateway's request is played
// by a stand-in that does what Caddy does: it asks neod's check first and copies the identity headers of a 2xx answer.

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const NAMES = { base: "example.test", sub: "lab" };
const HOST = "immich.lab.example.test";
const MINUTE = 60_000;
const APP_UPSTREAM: RouteUpstream = {
	host: "192.168.1.60",
	port: 2283,
	scheme: "http",
	tlsInsecure: false,
};
const APP_OWNER = {
	kind: "machine",
	uuid: "00000000-0000-4000-8000-000000000001",
} as const;

let dir: string;
let fake: FakeCloudflare;
let db: ReturnType<typeof openDb>;
let gateway: Gateway;
let caddy: ReturnType<typeof createMockCaddy>;
/** The gateway takes no new configuration while this is set. */
let held: boolean;
let listener: FastifyInstance;
let grants: ServiceGrants;
let routes: RouteStore;
let service: ReturnType<typeof createAssistantAccess>;
let features: string[];
let confirmed: "password" | "passkey" | null;
let live: Set<string>;
let stackReason: string | null;
/** Runs while neod looks at a stack's containers. */
let duringLook: () => void;
/** Runs between the Assistant's request and the check Caddy makes for it. */
let beforeCheck: () => void;
/** The addresses the requests went to, which are the ones they come from. */
let askedFrom: string[];
/** The home address this server holds now, and what the handshake with its own gateway shows. */
let lanNow: string;
let shows: "ok" | "certificate" | "unreachable";
const clock = { now: 1_800_000_000_000 };

/** What reached the app, past the check. */
let reached: Array<{
	method: string;
	path: string;
	headers: Record<string, string>;
	body: string | undefined;
}>;
/** What the app answers next; `lost`: no answer comes. */
let answer: (
	request: AppRequest,
) => Partial<AppReply> & { text?: string; lost?: boolean };

/**
 * What the loaded route of a host says of itself; Caddy writes it on every check, over whatever the caller sent. These
 * tests write their routes to the store, so the gateway loads them first, unless `held` keeps the older configuration.
 */
async function saidByCaddy(host: string): Promise<string | undefined> {
	if (!held) await gateway.apply();
	const config = (await caddy.config()) as {
		apps: {
			http: {
				servers: {
					internal: { routes: { match?: { host?: string[] }[] }[] };
				};
			};
		};
	};
	for (const entry of config.apps.http.servers.internal.routes) {
		if (entry.match?.[0]?.host?.[0] !== host) continue;
		const says = /"X-Neo-Leads-To":\["([^"]+)"\]/.exec(JSON.stringify(entry));
		if (says) return says[1];
	}
	return undefined;
}

async function throughTheGateway(
	address: string,
	host: string,
	request: AppRequest,
): Promise<AppReply | null> {
	askedFrom.push(address);
	const says = await saidByCaddy(host);
	beforeCheck();
	const check = await listener.inject({
		method: "GET",
		url: CHECK_PATH,
		headers: {
			...request.headers,
			...(says ? { "x-neo-leads-to": says } : {}),
			"x-neo-listener": "svc-auth",
			"x-forwarded-host": host,
			"x-forwarded-for": address,
			"x-forwarded-method": request.method,
			"x-forwarded-upgrade": "",
			"x-neo-uri": request.path,
		},
	});
	if (check.statusCode > 299)
		return {
			status: check.statusCode,
			contentType: String(check.headers["content-type"] ?? ""),
			location: String(check.headers.location ?? "") || null,
			setCookie: [],
			body: Buffer.from(check.body),
			truncated: false,
		};
	const told = Object.fromEntries(
		Object.entries(check.headers).flatMap(([name, value]) =>
			name.startsWith("remote-") ? [[name, String(value)]] : [],
		),
	);
	reached.push({
		method: request.method,
		path: request.path,
		headers: { ...request.headers, ...told },
		body: request.body,
	});
	const { text, lost, ...reply } = answer(request);
	if (lost) return null;
	return {
		status: 200,
		contentType: "application/json",
		location: null,
		setCookie: [],
		body: Buffer.from(text ?? '{"ok":true}'),
		truncated: false,
		...reply,
	};
}

beforeEach(async () => {
	clock.now = 1_800_000_000_000;
	dir = mkdtempSync(join(tmpdir(), "neo-assistant-"));
	fake = await startFakeCloudflare({
		zones: ["example.test"],
		tokens: { [TOKEN]: {} },
	});
	db = openDb(":memory:");
	runMigrations(db);
	db.insert(ownerTable)
		.values({ id: "owner", passwordHash: "x", createdAt: clock.now })
		.run();
	db.$client
		.prepare(
			"UPDATE app_person SET short_name = 'sam', email = 'sam@example.com' WHERE kind = 'owner'",
		)
		.run();
	routes = new RouteStore(db, () => clock.now);
	caddy = createMockCaddy();
	lanNow = "192.168.1.20";
	shows = "ok";
	gateway = new Gateway({
		db,
		clock: () => clock.now,
		caddy,
		units: createMockUnits(["neo-caddy.service"]),
		addresses: {
			...createMockAddresses({ tailscale: createMockTailscale() }),
			lan: async () => lanNow,
		},
		panelPort: 8080,
		issuer: "internal",
		acmeCa: "production",
		tokenFile: join(dir, "caddy", "cf-dns-token"),
		cloudflare: { api: fake.api },
		debounceMs: 1,
		probe: async () => null,
		visitorRequest: async () => null,
		appRequest: throughTheGateway,
		ownCheck: async () => shows,
		appLoginSocket: "/run/neo/app-login.sock",
		audienceOf: (route) => storedClient(db, route.owner)?.id ?? null,
	});
	await gateway.configure({ names: NAMES, token: TOKEN });
	features = ["gateway", "app-login"];
	held = false;
	confirmed = null;
	live = new Set(["s1"]);
	stackReason = null;
	duringLook = () => {};
	beforeCheck = () => {};
	askedFrom = [];
	reached = [];
	answer = () => ({});
	grants = new ServiceGrants({
		clock: () => clock.now,
		routes: () => gateway.routes(),
		names: () => NAMES,
		isLive: (id) => live.has(id),
		isAssistantLive: (id) =>
			assistantLive(db, clock.now, id, (s) => live.has(s)),
		db,
		loginEnabled: () => true,
	});
	const network = () => "lan" as const;
	const appLogin = createAppLogin({
		db,
		clock: () => clock.now,
		routes: () => gateway.routes(),
		names: () => NAMES,
		grants,
		isLive: (id) => live.has(id),
		session: () => null,
		network,
		passKeys: createPassKeys(
			db,
			new SecretStore(db, randomBytes(32), () => clock.now),
			() => clock.now,
		),
	});
	listener = await createServiceAuthApp({
		grants,
		login: appLogin.gate,
		network,
		panelOrigins: () => [],
		audit: () => {},
	});
	service = createAssistantAccess({
		db,
		clock: () => clock.now,
		routes: () => gateway.routes(),
		names: () => NAMES,
		gateway,
		grants,
		isLive: (id) => live.has(id),
		network,
		stack: async () => {
			duringLook();
			return stackReason;
		},
	});
});

afterEach(async () => {
	gateway.stop();
	await listener.close();
	await fake.close();
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

const ctx = (over: Record<string, unknown> = {}): Context =>
	({
		session: { id: "s1", ownerId: "owner", expiresAt: clock.now + 3_600_000 },
		ip: "192.168.1.9",
		network: "lan",
		peer: "127.0.0.1",
		forwardedProto: "https",
		listener: "internal",
		origin: "https://neo.lab.example.test",
		policy: { transportMode: () => "gateway" },
		services: { gateway, assistantAccess: service },
		deps: {
			db,
			clock: () => clock.now,
			config: { features },
			auth: {
				isActive: () => true,
				consumeCritical: (_session: unknown, require?: "passkey") => {
					if (!confirmed || (require && confirmed !== require))
						throw new NeoError("FORBIDDEN", "Confirm with your password");
					confirmed = null;
				},
			},
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
		...over,
	}) as unknown as Context;

const panel = () => appRouter.createCaller(ctx()).network.gateway.assistant;
const run = (chatId = "chat-1") =>
	appRouter.createCaller(ctx({ assistant: { chatId } })).network.gateway
		.assistant;

/** An address with sign-in that tells the app who it is. */
function address(
	label = "immich",
	owner: RouteOwner = APP_OWNER,
	policy: Partial<LoginPolicy> = {},
	upstream: RouteUpstream = APP_UPSTREAM,
) {
	const route = routes.put({
		owner,
		label,
		upstream,
		access: { kind: "any" },
		auth: "login",
	});
	saveClient(db, clock.now, owner, {
		name: label === "immich" ? "Immich" : label,
		policy: { ...DEFAULT_LOGIN_POLICY, tellApp: true, ...policy },
		enabled: true,
		portsConfirmed: true,
	});
	return route.id;
}

const allow = (
	route: string,
	over: { minutes?: number; chatId?: string; host?: string } = {},
) => {
	confirmed ??= "password";
	return panel().allow({
		route,
		host: HOST,
		minutes: 15,
		chatId: "chat-1",
		...over,
	});
};

const get = (route: string, path = "/api/things", chatId = "chat-1") =>
	run(chatId).request({ route, method: "GET", path });

describe("the OK", () => {
	test("is the owner's click only", async () => {
		const route = address();
		const input = { route, host: HOST, minutes: 15, chatId: "chat-1" };
		confirmed = "password";
		for (const over of [
			{ apiToken: { id: "t1", name: "script" } },
			{ assistant: { chatId: "chat-1" } },
			{
				session: {
					id: "s1",
					ownerId: "owner",
					expiresAt: clock.now + 1,
					tokenId: "t1",
				},
			},
		]) {
			const caller = appRouter.createCaller(ctx(over)).network.gateway
				.assistant;
			// refused before any confirmation is looked at; a token's session does not even sign in here
			await expect(caller.allow(input)).rejects.toMatchObject({
				code: expect.stringMatching(/^(FORBIDDEN|UNAUTHORIZED)$/),
			});
			await expect(caller.end({ id: "x" })).rejects.toBeDefined();
			await expect(caller.question({ route })).rejects.toBeDefined();
			await expect(caller.list()).rejects.toBeDefined();
		}
		expect(confirmed).toBe("password");
		confirmed = null;
		await expect(panel().allow(input)).rejects.toThrow(/Confirm/);
		expect(await panel().list()).toEqual([]);
	});

	test("says to the panel which leave runs and in which chat; nobody else reads it or what was asked", async () => {
		const leave = await allow(address(), { chatId: "chat-7" });
		expect(await panel().list()).toMatchObject([
			{ id: leave.id, chatId: "chat-7", name: "Immich", running: true },
		]);
		for (const over of [
			{ apiToken: { id: "t1", name: "script" } },
			{ assistant: { chatId: "chat-7" } },
		]) {
			const caller = appRouter.createCaller(ctx(over)).network.gateway
				.assistant;
			await expect(caller.list()).rejects.toBeDefined();
			await expect(caller.log({ id: leave.id })).rejects.toBeDefined();
		}
	});

	test("shows the app, and whether neod can see what it reaches", async () => {
		const route = address();
		expect(await panel().question({ route })).toEqual({
			name: "Immich",
			host: HOST,
			passkey: false,
			unseen: true,
			refused: null,
		});
		expect(await panel().apps()).toEqual({
			apps: [{ route, name: "Immich", host: HOST }],
			leave: null,
		});
	});

	test("asks for a passkey where the app does", async () => {
		const route = address("immich", APP_OWNER, { require: "passkey" });
		expect((await panel().question({ route })).passkey).toBe(true);
		await expect(allow(route)).rejects.toThrow(/Confirm/);
		expect(confirmed).toBe("password");
		confirmed = "passkey";
		await expect(allow(route)).resolves.toMatchObject({ state: "running" });
		expect((await get(route)) as object).not.toHaveProperty("needsOwner");
		expect(reached).toHaveLength(1);
	});

	test("takes no password confirmation of the server's own sign-in where the app asks for a passkey", async () => {
		const route = address("immich", APP_OWNER, { require: "passkey" });
		const password = "correct horse battery staple";
		db.update(ownerTable)
			.set({ passwordHash: await hashPassword(password) })
			.run();
		// the server's sign-in, not the stand-in of these tests
		const auth = createAuth(db, { now: () => clock.now });
		const { session } = await signIn(auth, password, "192.168.1.9");
		live.add(session.id);
		await auth.confirm(session, password, undefined, "192.168.1.9");
		const caller = appRouter.createCaller(
			ctx({
				session,
				deps: { db, clock: () => clock.now, config: { features }, auth },
			}),
		).network.gateway.assistant;
		await expect(
			caller.allow({ route, host: HOST, minutes: 15, chatId: "chat-1" }),
		).rejects.toThrow(CONFIRM_MESSAGE);
		expect(await panel().list()).toEqual([]);
		// and the confirmation is not used up
		auth.consumeCritical(session);
	});

	test("is for what was shown: another address or more than an hour gives nothing", async () => {
		const route = address();
		await expect(
			allow(route, { host: "other.lab.example.test" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(allow(route, { minutes: 61 })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(confirmed).toBe("password");
		expect(await panel().list()).toEqual([]);
	});
});

describe("a request with the OK", () => {
	test("is refused at the check where the address asks for a passkey and the OK was not given with one", async () => {
		const route = address();
		await allow(route);
		// the rule changes after neod looked at the leave and before Caddy asks
		beforeCheck = () => address("immich", APP_OWNER, { require: "passkey" });
		const reply = await get(route);
		expect(reply).toMatchObject({ status: 401 });
		expect(reached).toEqual([]);
	});

	test("goes from the Tailscale address to an app that is open over Tailscale only", async () => {
		const route = address();
		routes.put({
			owner: APP_OWNER,
			label: "immich",
			upstream: APP_UPSTREAM,
			access: { kind: "tailnet" },
		});
		await allow(route);
		expect(await get(route)).toMatchObject({ status: 200 });
		expect(askedFrom).toEqual([await gateway.ownAddress(route)]);
		expect(askedFrom[0]).toMatch(/^100\./);
	});

	test("is not offered for an app that is open to neither of this server's addresses, and takes no confirmation", async () => {
		const route = address();
		routes.put({
			owner: APP_OWNER,
			label: "immich",
			upstream: APP_UPSTREAM,
			access: { kind: "cidrs", cidrs: ["10.9.9.0/24"] },
		});
		await gateway.apply();
		expect((await panel().question({ route })).refused).toMatch(
			/cannot reach it/,
		);
		await expect(allow(route)).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(confirmed).toBe("password");
	});

	test.each([
		[
			"the sign-in is switched off and on again",
			(route: string) => {
				routes.setAuth(route, "neo", { widen: true });
				routes.setAuth(route, "login", { widen: true });
			},
		],
		[
			"the name is switched off and on again",
			() => {
				const stack = { kind: "stack", id: "docs" } as const;
				routes.remove(stack);
				routes.put({
					owner: stack,
					label: "docs",
					upstream: APP_UPSTREAM,
					access: { kind: "any" },
					auth: "login",
				});
			},
		],
		[
			"every address of the stack is removed and one is made again",
			() => {
				const stack = { kind: "stack", id: "docs" } as const;
				routes.removeAll("stack", "docs");
				routes.put({
					owner: stack,
					label: "docs",
					upstream: APP_UPSTREAM,
					access: { kind: "any" },
					auth: "login",
				});
			},
		],
	])(
		"has ended when %s, with nothing asked in between",
		async (_name, change) => {
			const route = address("docs", { kind: "stack", id: "docs" });
			await allow(route, { host: "docs.lab.example.test" });
			change(route);
			const now = routes.byOwner({ kind: "stack", id: "docs" })?.id as string;
			expect(await get(now)).toMatchObject({ needsOwner: true });
			expect(reached).toEqual([]);
		},
	);

	test("is not given for an address that leads to another neod", async () => {
		const route = address();
		markOtherNeod(db, clock.now, APP_OWNER, "neo.lab2.example.test");
		expect((await panel().question({ route })).refused).toMatch(/another neod/);
		await expect(allow(route)).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(confirmed).toBe("password");
	});

	test("goes nowhere once this server no longer holds the address the gateway was loaded on", async () => {
		const route = address();
		// open to the home network only, so that no other address of this server would do
		routes.put({
			owner: APP_OWNER,
			label: "immich",
			upstream: APP_UPSTREAM,
			access: { kind: "lan" },
		});
		await allow(route);
		// a new lease: whoever has the old address now would be the one to answer there
		lanNow = "192.168.1.21";
		const answer = await get(route).then(
			(reply) => reply,
			(error) => error,
		);
		expect(askedFrom).toEqual([]);
		expect(reached).toEqual([]);
		expect(db.select().from(appAssistantRequest).all()).toEqual([]);
		expect(answer).toMatchObject({ code: "FORBIDDEN" });
	});

	test.each([
		["certificate", /cannot check the gateway's certificate/],
		["unreachable", /does not answer/],
	] as const)(
		"is not offered and sends nothing while its own gateway shows: %s",
		async (seen, why) => {
			const route = address();
			shows = seen;
			expect((await panel().question({ route })).refused).toMatch(why);
			await expect(allow(route)).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(confirmed).toBe("password");
			shows = "ok";
			await allow(route);
			shows = seen;
			await expect(get(route)).rejects.toThrow(why);
			expect(askedFrom).toEqual([]);
			expect(db.select().from(appAssistantRequest).all()).toEqual([]);
		},
	);

	test("ends with the owner's sign-in also while neod looks at the app's containers", async () => {
		const route = address("docs", { kind: "stack", id: "docs" });
		await allow(route, { host: "docs.lab.example.test" });
		duringLook = () => live.delete("s1");
		expect(await get(route)).toMatchObject({ needsOwner: true });
		expect(reached).toEqual([]);
		// and nothing is written down as sent
		expect(db.select().from(appAssistantRequest).all()).toEqual([]);
	});

	test("reads and changes as the owner, with the group assistant", async () => {
		const route = address();
		await allow(route);
		const reply = await run().request({
			route,
			method: "POST",
			path: "/api/albums?name=x",
			headers: { "content-type": "application/json" },
			body: '{"a":1}',
		});
		expect(reply).toEqual({
			status: 200,
			contentType: "application/json",
			location: null,
			outside: false,
			body: '{"ok":true}',
			truncated: false,
			csrf: null,
		});
		expect(reached).toMatchObject([
			{
				method: "POST",
				path: "/api/albums?name=x",
				body: '{"a":1}',
				headers: {
					"remote-user": "sam",
					"remote-groups": "owner,assistant",
					origin: `https://${HOST}`,
					"sec-fetch-site": "same-origin",
					"content-type": "application/json",
				},
			},
		]);
		// the grant lived for that one request
		expect(db.select().from(appGrant).all()).toEqual([]);
	});

	test("passes the same gate: a route built for where the address led before reaches nothing", async () => {
		const before = address();
		await gateway.apply();
		held = true;
		const route = address("immich", APP_OWNER, {}, {
			...APP_UPSTREAM,
			port: 2284,
		} as RouteUpstream);
		expect(route).toBe(before);
		await allow(route);

		expect(await get(route)).toMatchObject({ status: 503 });
		expect(reached).toEqual([]);
		held = false;
		expect(await get(route)).toMatchObject({ status: 200 });
	});

	test("goes to that app for that conversation only", async () => {
		const route = address();
		const other = address("grafana", {
			kind: "machine",
			uuid: "00000000-0000-4000-8000-000000000002",
		});
		await allow(route);
		for (const answered of [await get(route, "/", "chat-2"), await get(other)])
			expect(answered).toMatchObject({ needsOwner: true, maxMinutes: 60 });
		expect(reached).toEqual([]);
		expect((await run("chat-2").apps()).leave).toBeNull();
		expect((await run().apps()).leave).toMatchObject({ chatId: "chat-1" });
		// a new OK ends the one before
		confirmed = "password";
		await panel().allow({
			route: other,
			host: "grafana.lab.example.test",
			minutes: 5,
			chatId: "chat-2",
		});
		expect(await get(route)).toMatchObject({ needsOwner: true });
		expect((await panel().list()).map((l) => l.state).sort()).toEqual([
			"ended",
			"running",
		]);
	});

	test.each([
		[
			"on time",
			async () => {
				clock.now += 15 * MINUTE;
			},
		],
		[
			"by the button",
			async () => {
				const [leave] = await panel().list();
				await panel().end({ id: leave?.id as string });
			},
		],
		["by signing out", async () => void live.delete("s1")],
		[
			"by pointing the address elsewhere",
			async () =>
				void routes.put({
					owner: APP_OWNER,
					label: "immich",
					upstream: { ...APP_UPSTREAM, port: 9999 },
					access: { kind: "any" },
				}),
		],
		[
			"by another IP of the machine",
			async () =>
				void routes.put({
					owner: APP_OWNER,
					label: "immich",
					upstream: { ...APP_UPSTREAM, host: "192.168.1.61" },
					access: { kind: "any" },
				}),
		],
	])("is over %s", async (_name, ending) => {
		const route = address();
		await allow(route);
		await get(route);
		await ending();
		expect(await get(route)).toMatchObject({ needsOwner: true });
		expect(reached).toHaveLength(1);
		const [leave] = await panel().list();
		expect(leave).toMatchObject({ running: false, requests: 1 });
		expect(["ended", "expired"]).toContain(leave?.state);
		expect((await panel().apps()).leave).toBeNull();
	});

	test("is over when the address asks for no sign-in any more", async () => {
		const route = address();
		await allow(route);
		routes.setAuth(route, "none", { widen: true });
		await expect(get(route)).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(reached).toEqual([]);
		routes.setAuth(route, "login");
		expect(await get(route)).toMatchObject({ needsOwner: true });
	});

	test("is over after 500 requests", async () => {
		const route = address();
		const leave = await allow(route);
		for (let i = 0; i < 499; i++)
			db.insert(appAssistantRequest)
				.values({ accessId: leave.id, at: clock.now, method: "GET", path: "/" })
				.run();
		expect(await get(route)).not.toHaveProperty("needsOwner");
		expect(await get(route)).toMatchObject({ needsOwner: true });
		expect(reached).toHaveLength(1);
		expect((await panel().list())[0]).toMatchObject({
			state: "ended",
			requests: 500,
		});
	});

	test("is not sent with a leave whose time ran out while it was judged", async () => {
		const route = address();
		await allow(route, { minutes: 1 });
		clock.now += MINUTE - 1;
		const first = get(route);
		clock.now += 1;
		expect(await first).toMatchObject({ needsOwner: true });
		expect(reached).toEqual([]);
	});

	test("never to an address of neod, nor to an app that can reach the server", async () => {
		const self = address(
			"self",
			{ kind: "machine", uuid: "00000000-0000-4000-8000-000000000003" },
			{},
			{ ...APP_UPSTREAM, host: "127.0.0.1", port: 8080 },
		);
		confirmed = "password";
		await expect(
			panel().allow({
				route: self,
				host: "self.lab.example.test",
				minutes: 5,
				chatId: "chat-1",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const stack = address("docs", { kind: "stack", id: "docs" });
		stackReason = "docs-web: this container can reach the host";
		expect((await panel().question({ route: stack })).refused).toBe(
			stackReason,
		);
		await expect(
			allow(stack, { host: "docs.lab.example.test" }),
		).rejects.toThrow(/can reach the host/);
		expect(confirmed).toBe("password");
		// the same is asked at every request
		stackReason = null;
		await allow(stack, { host: "docs.lab.example.test" });
		stackReason = "docs-web: this container can reach the host";
		await expect(get(stack)).rejects.toThrow(/can reach the host/);
		expect(reached).toEqual([]);
		const offered = (await panel().apps()).apps.map((a) => a.host);
		expect(offered).not.toContain("neo.lab.example.test");
		expect(offered).not.toContain("login.lab.example.test");
	});

	test("is on record without query, body or header", async () => {
		const route = address();
		const leave = await allow(route);
		await run().request({
			route,
			method: "PATCH",
			path: "/api/user?password=hunter22",
			headers: { "x-csrf-token": "csrf-value-1" },
			body: "secret-body",
		});
		const log = await panel().log({ id: leave.id });
		expect(log).toEqual([
			{ at: clock.now, method: "PATCH", path: "/api/user", status: 200 },
		]);
		const written = JSON.stringify([
			db.select().from(audit).all(),
			db.select().from(appAssistantRequest).all(),
		]);
		expect(written).not.toMatch(/hunter22|secret-body|csrf-value-1/);
		expect(written).toContain("app-login.assistant.allowed");
	});

	test("is not sent when it cannot be recorded", async () => {
		const route = address();
		await allow(route);
		db.$client.exec(
			"CREATE TRIGGER no_record BEFORE INSERT ON app_assistant_request BEGIN SELECT RAISE(ABORT, 'full'); END",
		);
		await expect(get(route)).rejects.toBeDefined();
		expect(reached).toEqual([]);
	});

	test("follows no redirect and names none that leaves the app", async () => {
		const route = address();
		await allow(route);
		for (const [location, expected] of [
			["https://elsewhere.example.com/x", { location: null, outside: true }],
			["//elsewhere.example.com/x", { location: null, outside: true }],
			["http://immich.lab.example.test/x", { location: null, outside: true }],
			["/next?page=2", { location: "/next?page=2", outside: false }],
			[`https://${HOST}/there`, { location: "/there", outside: false }],
		] as const) {
			answer = () => ({ status: 302, location });
			expect(await get(route)).toMatchObject({ status: 302, ...expected });
		}
		expect(reached).toHaveLength(5);
	});

	test.each([
		"cookie",
		"host",
		"origin",
		"authorization",
		"x-forwarded-for",
		"remote-user",
		"sec-fetch-site",
	])("takes no header %s of the Assistant's", async (name) => {
		const route = address();
		await allow(route);
		await expect(
			run().request({
				route,
				method: "GET",
				path: "/",
				headers: { [name]: "x" } as never,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			run().request({
				route,
				method: "GET",
				path: "/",
				headers: { accept: "a\r\nCookie: x" },
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(reached).toEqual([]);
	});

	test.each([
		"api",
		"//elsewhere.example.com/",
		"/\\elsewhere",
		"/a b",
		"/x\r\ny",
		"/x#y",
		"/.well-known/neo-login/logout",
		"/.Well-Known/NEO-login/callback",
		"/%2ewell-known/neo-login/logout",
		"/x/../.well-known/neo-login/logout",
		"/x/%2e%2e/y",
		"//.well-known//neo-desktop",
		"/%252e%252e/x",
	])("sends no path like %j", async (path) => {
		const route = address();
		await allow(route);
		await expect(get(route, path)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(reached).toEqual([]);
	});

	test("brings back no token, grant or cookie, and the request-forgery value", async () => {
		const route = address();
		await allow(route);
		const jwt = `eyJ${"a".repeat(20)}.${"b".repeat(30)}.${"c".repeat(20)}`;
		answer = () => ({
			setCookie: [
				"session=app-session-123456; Path=/; HttpOnly",
				"XSRF-TOKEN=forgery-value-1; Path=/",
				"__Host-neo_svc=forged; Secure",
				"neo_session=forged",
				"gone=x; Max-Age=0",
			],
		});
		const first = await get(route);
		expect(first).toMatchObject({ csrf: "forgery-value-1" });
		expect(JSON.stringify(first)).not.toContain("app-session-123456");
		answer = (request) => ({
			contentType: "text/html",
			text: `${request.headers.cookie}\n${jwt}\nforgery-value-1`,
		});
		const second = await get(route);
		const sent = reached[1]?.headers.cookie ?? "";
		expect(sent).toContain("session=app-session-123456");
		expect(sent).toContain("XSRF-TOKEN=forgery-value-1");
		expect(sent).not.toContain("forged");
		const grant = /__Host-neo_svc=([A-Za-z0-9_-]+)/.exec(sent)?.[1] as string;
		const text = JSON.stringify(second);
		for (const secret of [grant, "app-session-123456", "eyJ"])
			expect(text).not.toContain(secret);
		expect(text).toContain("forgery-value-1");
	});

	test("cuts a long answer and shows no bytes of other kinds", async () => {
		const route = address();
		await allow(route);
		answer = () => ({ contentType: "text/plain", text: "x".repeat(200_500) });
		const long = await get(route);
		expect(long).toMatchObject({ truncated: true });
		expect((long as { body: string }).body).toHaveLength(200_000);
		answer = () => ({ contentType: "image/png", text: "PNG" });
		expect(await get(route)).toMatchObject({
			contentType: "image/png",
			body: "",
		});
	});

	test("says that the app did not answer, and keeps it on record", async () => {
		const route = address();
		const leave = await allow(route);
		answer = () => ({ lost: true });
		await expect(get(route)).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
		expect(await panel().log({ id: leave.id })).toMatchObject([
			{ path: "/api/things", status: null },
		]);
		expect(db.select().from(appGrant).all()).toEqual([]);
	});

	test("is not for the panel to send", async () => {
		const route = address();
		await allow(route);
		await expect(
			panel().request({ route, method: "GET", path: "/" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(reached).toEqual([]);
	});

	test("is in the attention list while it runs", async () => {
		const route = address();
		await allow(route);
		const items = assistantAttention(service.running());
		expect(items).toHaveLength(1);
		expect(items[0]?.title).toMatch(
			/^The Assistant may change things in Immich until \d\d:\d\d UTC$/,
		);
		expect(items[0]).toMatchObject({
			detail:
				"You allowed it. End it early, or see what it asked, under Access to apps.",
			href: "/assistant/apps",
		});
		live.delete("s1");
		expect(assistantAttention(service.running())).toEqual([]);
	});

	test("needs the feature", async () => {
		const route = address();
		features = ["gateway"];
		confirmed = "password";
		await expect(allow(route)).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
		await expect(get(route)).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
		expect(confirmed).toBe("password");
	});
});

describe("what a stack's containers can reach", () => {
	const security = {
		privileged: false,
		capAdd: [],
		networkMode: "bridge",
		pidMode: "",
		ipcMode: "private",
		utsMode: "",
		usernsMode: "",
		devices: [],
		securityOpt: [],
	};
	const plain = { id: "c1", name: "web", security, mounts: [], labels: {} };
	const judge = (
		containers: Array<{ id: string; name: string }> | null,
		record: unknown,
	) =>
		judgeStack({
			containersOf: async () => containers,
			docker: {
				container: async () => record as never,
				volumes: async () => [],
			},
		})("stack");

	test("lets a plain one through and nothing that can reach the server or cannot be judged", async () => {
		const one = [{ id: "c1", name: "web" }];
		expect(await judge(one, plain)).toBeNull();
		for (const record of [
			{ ...plain, security: { ...security, privileged: true } },
			{
				...plain,
				mounts: [
					{
						type: "bind",
						source: "/var/run/docker.sock",
						target: "/var/run/docker.sock",
						readOnly: false,
					},
				],
			},
			null,
		])
			expect(await judge(one, record)).toEqual(expect.any(String));
		expect(await judge([], plain)).toEqual(expect.any(String));
		expect(await judge(null, plain)).toEqual(expect.any(String));
	});
});
