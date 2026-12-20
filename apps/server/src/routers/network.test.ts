import {
	createHost,
	createMockAdvertisedRoutes,
	createMockHelper,
	createMockTailscale,
} from "@neo/host";
import type { FeatureId, TailscaleStatus } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appRouter } from "./index.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(
	features: FeatureId[],
	tailscaleCalls?: string[],
	tailscaleStatus?: Partial<TailscaleStatus>,
) {
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0 });
	const real = createMockTailscale({ status: tailscaleStatus });
	const host = {
		...createHost({ NEO_HOST: "mock" }),
		tailscale: {
			status: () => {
				tailscaleCalls?.push("status");
				return real.status();
			},
		},
	};
	const app = await createApp({
		db,
		auth,
		host,
		clock: () => T0,
		config: {
			origins: [ORIGIN],
			features,
			version: "1",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await app.inject({
		method: "POST",
		url: "/trpc/auth.login",
		headers: {
			origin: ORIGIN,
			"content-type": "application/json",
			cookie: knownDevice(auth),
		},
		payload: JSON.stringify({ password: PASSWORD }),
	});
	const cookie = sessionCookieOf(login.headers["set-cookie"]) as string;
	return {
		signedIn: () =>
			app.inject({
				url: "/trpc/network.tailscale.status",
				headers: { cookie },
			}),
		anonymous: () => app.inject({ url: "/trpc/network.tailscale.status" }),
	};
}

describe("network.tailscale.status", () => {
	test("answers with the driver's status when the feature is on", async () => {
		const t = await setup(["settings.network"]);
		const reply = await t.signedIn();
		expect(reply.statusCode).toBe(200);
		expect(reply.json().result.data).toMatchObject({
			installed: true,
			backend: "running",
			ipv4: "100.64.0.7",
			dnsName: "neo.example-tailnet.ts.net",
		});
	});

	test("a peer's route is listed with the local networks it overlaps", async () => {
		const t = await setup(["settings.network"], undefined, {
			acceptRoutes: false,
			advertisedByPeers: [
				{
					peer: "reverse-proxy",
					routes: [
						{ cidr: "10.10.0.0/24", overlaps: [] },
						{ cidr: "192.168.0.0/16", overlaps: [] },
						{ cidr: "172.23.0.0/16", overlaps: [] },
					],
				},
			],
		});
		const reply = await t.signedIn();
		expect(reply.statusCode).toBe(200);
		expect(reply.json().result.data).toMatchObject({
			acceptRoutes: false,
			advertisedByPeers: [
				{
					peer: "reverse-proxy",
					routes: [
						{ cidr: "10.10.0.0/24", overlaps: [] },
						{ cidr: "192.168.0.0/16", overlaps: ["LAN 192.168.1.0/24"] },
						{ cidr: "172.23.0.0/16", overlaps: ["Docker pool 172.20.0.0/14"] },
					],
				},
			],
		});
	});

	test("needs a session and asks the driver nothing without one", async () => {
		const calls: string[] = [];
		const t = await setup(["settings.network"], calls);
		const reply = await t.anonymous();
		expect(reply.statusCode).toBe(401);
		expect(calls).toEqual([]);
	});

	test("is UNAVAILABLE while the feature is off, and the driver is not asked", async () => {
		const calls: string[] = [];
		const t = await setup(["home"], calls);
		const reply = await t.signedIn();
		expect(reply.json().error.data.neoCode).toBe("UNAVAILABLE");
		expect(calls).toEqual([]);
	});
});

describe("network.tailscale routes the NUC advertises", () => {
	test("the status gives the LAN network and a problem for an advertised route outside it", async () => {
		const t = await setup(["settings.network"], undefined, {
			advertised: [
				{ cidr: "192.168.1.20/32", approved: true, problem: null },
				{ cidr: "10.10.0.5/32", approved: false, problem: null },
			],
		});
		const reply = await t.signedIn();
		expect(reply.json().result.data).toMatchObject({
			lanCidr: "192.168.1.0/24",
			advertised: [
				{ cidr: "192.168.1.20/32", approved: true, problem: null },
				{
					cidr: "10.10.0.5/32",
					approved: false,
					problem: "not inside the LAN 192.168.1.0/24",
				},
			],
		});
	});

	test("a stopped daemon has no LAN network and no routes", async () => {
		const t = await setup(["settings.network"], undefined, {
			backend: "stopped",
			ipv4: null,
		});
		const reply = await t.signedIn();
		expect(reply.json().result.data).toMatchObject({
			lanCidr: null,
			advertised: [],
		});
	});
});

describe("network.tailscale.setRoutes", () => {
	let db: ReturnType<typeof openDb>;
	let recent: boolean;
	let helperCalls: Array<{ op: string; args: unknown }>;
	let features: string[];
	let routeStore: ReturnType<typeof createMockAdvertisedRoutes>;
	let tsStatus: Partial<TailscaleStatus>;
	beforeEach(() => {
		db = openDb(":memory:");
		runMigrations(db);
		helperCalls = [];
		features = ["settings.network"];
		routeStore = createMockAdvertisedRoutes();
		tsStatus = {};
	});
	afterEach(() => db.$client.close());

	const caller = () => {
		const mock = createHost({ NEO_HOST: "mock" });
		const host = {
			...mock,
			tailscale: createMockTailscale({ routes: routeStore, status: tsStatus }),
			helper: {
				available: () => mock.helper.available(),
				call: ((op: string, args: unknown) => {
					helperCalls.push({ op, args });
					return createMockHelper({ tailscaleRoutes: routeStore }).call(
						op as never,
						args as never,
					);
				}) as typeof mock.helper.call,
			},
		};
		return appRouter.createCaller({
			session: { id: "s1", ownerId: "owner" },
			ip: "10.0.0.9",
			network: "lan",
			services: {},
			deps: {
				db,
				clock: () => T0,
				config: { features },
				host,
				auth: {
					isActive: () => true,
				},
			},
			csrf: { valid: () => true },
			csrfHeader: "csrf",
		} as unknown as Context);
	};
	const audits = () =>
		(
			db.$client
				.prepare("select action, target from audit order by id")
				.all() as { action: string; target: string }[]
		).map((a) => `${a.action} ${a.target}`);

	test("a valid list is normalised, sent to the helper, audited, and the fresh status comes back", async () => {
		const status = await caller().network.tailscale.setRoutes({
			routes: ["192.168.1.48/28", " 192.168.1.20", "192.168.1.20/32"],
			previous: [],
		});
		expect(helperCalls).toEqual([
			{
				op: "tailscale.routes.set",
				args: { routes: ["192.168.1.20/32", "192.168.1.48/28"] },
			},
		]);
		expect(audits()).toEqual([
			"network.tailscale.routes 192.168.1.20/32,192.168.1.48/28",
		]);
		expect(status.lanCidr).toBe("192.168.1.0/24");
		expect(status.advertised).toEqual([
			{ cidr: "192.168.1.20/32", approved: true, problem: null },
			{ cidr: "192.168.1.48/28", approved: false, problem: null },
		]);
	});

	test("an empty list clears the routes and is audited as none", async () => {
		routeStore.set(["192.168.1.20/32"]);
		const status = await caller().network.tailscale.setRoutes({
			routes: [],
			previous: ["192.168.1.20/32"],
		});
		expect(helperCalls[0]).toEqual({
			op: "tailscale.routes.set",
			args: { routes: [] },
		});
		expect(status.advertised).toEqual([]);
		expect(audits()).toEqual(["network.tailscale.routes none"]);
	});

	test.each([
		["outside the LAN", ["10.10.0.5"], /not inside the LAN 192\.168\.1\.0\/24/],
		["the default route", ["0.0.0.0/0"], /default route/],
		["host bits set", ["192.168.1.1/24"], /host bits/],
		["garbage", ["hello"], /not an IPv4/],
	])(
		"%s is INVALID and the helper is not called",
		async (_name, routes, text) => {
			await expect(
				caller().network.tailscale.setRoutes({ routes, previous: [] }),
			).rejects.toMatchObject({ cause: { code: "INVALID", message: text } });
			expect(helperCalls).toEqual([]);
			expect(audits()).toEqual([]);
		},
	);

	test("21 routes are refused by the input schema before anything runs", async () => {
		await expect(
			caller().network.tailscale.setRoutes({
				routes: Array.from({ length: 21 }, (_, i) => `192.168.1.${i + 1}`),
				previous: [],
			}),
		).rejects.toBeDefined();
		expect(helperCalls).toEqual([]);
	});

	test("is UNAVAILABLE while the feature settings.network is off", async () => {
		features = ["home"];
		await expect(
			caller().network.tailscale.setRoutes({
				routes: ["192.168.1.20"],
				previous: [],
			}),
		).rejects.toMatchObject({ cause: { code: "UNAVAILABLE" } });
		expect(helperCalls).toEqual([]);
	});

	test("a helper that refuses is passed on and nothing is audited", async () => {
		const c = appRouter.createCaller({
			session: { id: "s1", ownerId: "owner" },
			ip: "10.0.0.9",
			network: "lan",
			services: {},
			deps: {
				db,
				clock: () => T0,
				config: { features },
				host: {
					...createHost({ NEO_HOST: "mock" }),
					helper: createMockHelper({ running: false }),
				},
				auth: { isActive: () => true },
			},
			csrf: { valid: () => true },
			csrfHeader: "csrf",
		} as unknown as Context);
		await expect(
			c.network.tailscale.setRoutes({
				routes: ["192.168.1.20"],
				previous: [],
			}),
		).rejects.toMatchObject({ cause: { code: "UNAVAILABLE" } });
		expect(audits()).toEqual([]);
	});

	describe("the host's own list is read fresh and checked before anything changes", () => {
		const refused = async (
			status: Partial<TailscaleStatus>,
			store: string[],
			previous: string[],
			code: string,
			message: RegExp,
		) => {
			tsStatus = status;
			routeStore.set(store);
			await expect(
				caller().network.tailscale.setRoutes({
					routes: ["192.168.1.20", ...store],
					previous,
				}),
			).rejects.toMatchObject({ cause: { code, message } });
			expect(helperCalls).toEqual([]);
			expect(audits()).toEqual([]);
			expect(routeStore.get()).toEqual(store);
		};

		test("is UNAVAILABLE while the list is unknown, and the helper is not called", async () => {
			await refused(
				{ advertisedKnown: false },
				["192.168.1.30/32"],
				[],
				"UNAVAILABLE",
				/could not be read; nothing was changed/,
			);
		});

		test("is UNAVAILABLE while the daemon is not running", async () => {
			await refused(
				{ backend: "stopped", ipv4: null },
				[],
				[],
				"UNAVAILABLE",
				/not running/,
			);
		});

		test("is INVALID while an entry neod does not manage is advertised (IPv6, 4via6)", async () => {
			await refused(
				{ advertisedOther: ["fd00::/64", "fd7a:115c:a1e0:b1a::/64"] },
				[],
				[],
				"INVALID",
				/also advertises fd00::\/64, fd7a:115c:a1e0:b1a::\/64, which neod does not manage/,
			);
		});

		test("is INVALID while an exit node is advertised", async () => {
			await refused(
				{ advertisedExitNode: true },
				["192.168.1.30/32"],
				["192.168.1.30/32"],
				"INVALID",
				/exit node/,
			);
		});

		test("is CONFLICT when the client saw another list than the host has now", async () => {
			await refused(
				{},
				["192.168.1.30/32", "192.168.1.31/32"],
				["192.168.1.30/32"],
				"CONFLICT",
				/changed meanwhile; look again/,
			);
		});

		test("the list the client saw may come in another order or with a duplicate", async () => {
			routeStore.set(["192.168.1.30/32", "192.168.1.31/32"]);
			const status = await caller().network.tailscale.setRoutes({
				routes: ["192.168.1.30", "192.168.1.31", "192.168.1.32"],
				previous: ["192.168.1.31/32", "192.168.1.30/32", "192.168.1.31/32"],
			});
			expect(status.advertised.map((r) => r.cidr)).toEqual([
				"192.168.1.30/32",
				"192.168.1.31/32",
				"192.168.1.32/32",
			]);
		});
	});
});
