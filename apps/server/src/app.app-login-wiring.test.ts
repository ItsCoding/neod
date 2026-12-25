import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type MockCaddy } from "@neo/host";
import { DEFAULT_GATEWAY_SETTINGS, NeoError } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { createLocalJWKSet, jwtVerify } from "jose";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { sessionOn } from "../test/signin.js";
import { createApp } from "./app.js";
import { saveClient, storedClient } from "./app-login/clients.js";
import { addStack } from "./app-login/test-harness.js";
import { createAuth } from "./auth/sessions.js";
import { CloudflareService } from "./cloudflare/service.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import {
	appClient,
	appPassKey,
	appPerson,
	gatewayRoute,
	oidcClient,
	owner,
	publicHostname,
	setting,
	stack,
	stackExposure,
	stackIp,
} from "./db/schema.js";
import type { CertProbe } from "./gateway/certs.js";
import { RouteStore } from "./gateway/routes.js";

// `createApp` with the feature `app-login` and without the desktop: the two sockets, the panel's side of the hop, the
// gateway's route of the sign-in host, and one sign-in through all of them.

const T0 = 1_800_000_000_000;
const APP = "immich.lab.example.test";
const LOGIN = "login.lab.example.test";
const PANEL = "neo.lab.example.test";

let dir: string;
let check: string;
let signIn: string;
let app: FastifyInstance | undefined;
let db: ReturnType<typeof openDb>;
let host: ReturnType<typeof createHost>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-al-"));
	check = join(dir, "svc.sock");
	signIn = join(dir, "login.sock");
	db = openDb(":memory:");
	runMigrations(db);
	host = createHost({ NEO_HOST: "mock" });
});
afterEach(async () => {
	await app?.close();
	app = undefined;
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

async function start(
	features: string[],
	beforeApp?: () => void,
	probe: () => Promise<CertProbe | null> = async () => null,
	hostname?: () => string | null,
	apiSocket = join(dir, "signin.sock"),
	/** The tunnel listener's port: with it neod writes the tunnel's routes. */
	ingress?: number,
) {
	db.insert(setting)
		.values({
			key: "gateway",
			value: {
				...DEFAULT_GATEWAY_SETTINGS,
				names: { base: "example.test", sub: "lab" },
				issuer: "internal",
			},
			updatedAt: T0,
		})
		.run();
	db.insert(owner)
		.values({ id: "owner", passwordHash: "x", createdAt: T0 })
		.run();
	addStack(db, "immich");
	new RouteStore(db, () => T0).put({
		owner: { kind: "stack", id: "immich" },
		label: "immich",
		upstream: {
			host: "172.30.1.2",
			port: 80,
			scheme: "http",
			tlsInsecure: false,
		},
		access: { kind: "any" },
		auth: "login",
	});
	saveClient(
		db,
		T0,
		{ kind: "stack", id: "immich" },
		{
			name: "Immich",
			policy: {
				require: "session",
				tellApp: true,
				skipLan: false,
				openPaths: [],
			},
			enabled: true,
		},
	);
	beforeApp?.();
	app = await createApp({
		db,
		auth: createAuth(db, { now: () => T0 }),
		host,
		clock: () => T0,
		dataKey: randomBytes(32),
		config: {
			port: 8080,
			origins: ["http://127.0.0.1:8080"],
			features: features as never,
			version: "9.9.9",
			cookieSecure: "auto",
		},
		gateway: {
			issuer: "internal",
			tokenFile: join(dir, "token"),
			debounceMs: 1,
			probe,
		},
		desktop: { svcAuth: { socket: check } },
		appLogin: { socket: signIn },
		signIn: { apiSocket, hostname },
		...(ingress === undefined ? {} : { git: { ingress: { port: ingress } } }),
	});
	await app.ready();
}

interface Answer {
	status: number;
	headers: Record<string, any>;
	body: string;
}

function via(
	socketPath: string,
	path: string,
	headers: Record<string, string>,
): Promise<Answer> {
	return new Promise((resolve, reject) => {
		const req = request({ socketPath, path, headers }, (res) => {
			let body = "";
			res.on("data", (c) => {
				body += c;
			});
			res.on("end", () =>
				resolve({ status: res.statusCode ?? 0, headers: res.headers, body }),
			);
		});
		req.on("error", reject);
		req.end();
	});
}

const NAVIGATE = {
	"sec-fetch-mode": "navigate",
	"sec-fetch-dest": "document",
	"x-forwarded-for": "192.168.1.50",
};
/** What the route Caddy was given for the app says of itself; Caddy writes it on every check. */
const saidByCaddy = async (): Promise<string | undefined> => {
	await loadedRoutes();
	const caddy = host.caddy as MockCaddy;
	return /"X-Neo-Leads-To":\["([^"]+)"\]/.exec(
		JSON.stringify(await caddy.config()),
	)?.[1];
};
const atCheck = async (cookie?: string, path = "/check/address") => {
	const says = await saidByCaddy();
	return via(check, path, {
		...NAVIGATE,
		...(says ? { "x-neo-leads-to": says } : {}),
		"x-neo-listener": "svc-auth",
		"x-forwarded-host": APP,
		"x-forwarded-method": "GET",
		"x-forwarded-upgrade": "",
		"x-neo-uri": "/albums?x=1",
		...(cookie ? { cookie } : {}),
	});
};
const atSignIn = (path: string, cookie?: string) =>
	via(signIn, path, {
		...NAVIGATE,
		host: LOGIN,
		"x-neo-listener": "app-login",
		...(cookie ? { cookie } : {}),
	});

const cookiesOf = (answer: Answer): string =>
	[answer.headers["set-cookie"] ?? []]
		.flat()
		.filter((line: string) => !/Max-Age=0/.test(line))
		.map((line: string) => line.split(";")[0])
		.join("; ");
const pathOf = (answer: Answer) => {
	const url = new URL(String(answer.headers.location));
	return `${url.pathname}${url.search}`;
};

const loadedRoutes = async () => {
	const caddy = host.caddy as MockCaddy;
	for (let i = 0; i < 200; i++) {
		const config = (await caddy.config()) as any;
		const routes = config?.apps?.http?.servers?.internal?.routes;
		if (routes) return routes as any[];
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error("the gateway loaded no configuration");
};

describe("with the feature app-login and no desktop", () => {
	test("one sign-in goes through both sockets and the panel, and the app is told who it was", async () => {
		await start(["home", "gateway", "app-login"]);
		const session = sessionOn(db, "lan", T0);

		const first = await atCheck();
		expect(first.status).toBe(302);
		expect(String(first.headers.location)).toMatch(
			new RegExp(`^https://${LOGIN}/start\\?app=`),
		);
		const binding = cookiesOf(first);
		const asked = await atSignIn(pathOf(first));
		expect(asked.status).toBe(200);
		expect(asked.body).toContain("Sign in to open Immich");

		const state = new URL(String(first.headers.location)).searchParams.get(
			"app",
		);
		const hop = await atSignIn(`/continue?app=${state}`);
		expect(String(hop.headers.location)).toMatch(
			new RegExp(`^https://${PANEL}/app-login/confirm\\?hop=`),
		);
		const confirmed = await (app as FastifyInstance).inject({
			url: pathOf(hop),
			remoteAddress: "127.0.0.1",
			headers: {
				...NAVIGATE,
				host: PANEL,
				"x-forwarded-proto": "https",
				// over https only the `__Host-` name counts
				cookie: `__Host-${session.cookie}`,
			},
		});
		expect(confirmed.statusCode, confirmed.body).toBe(303);
		const back = new URL(String(confirmed.headers.location));
		const returned = await atSignIn(
			`${back.pathname}${back.search}`,
			cookiesOf(hop),
		);
		expect(returned.status, returned.body).toBe(303);
		const done = await via(check, pathOf(returned), {
			...NAVIGATE,
			"x-neo-listener": "svc-auth",
			"x-forwarded-host": APP,
			cookie: binding,
		});
		expect(done.status, done.body).toBe(303);
		expect(done.headers.location).toBe("/albums?x=1");

		const passed = await atCheck(cookiesOf(done));
		expect(passed.status).toBe(204);
		expect(passed.headers["remote-user"]).toBe("owner");
		expect(passed.headers["remote-groups"]).toBe("owner");

		// and the pass, which the keys of the sign-in host check
		const keys = await atSignIn("/.well-known/jwks.json");
		const { payload } = await jwtVerify(
			String(passed.headers["x-neo-jwt-assertion"]),
			createLocalJWKSet(JSON.parse(keys.body)),
			{
				issuer: `https://${LOGIN}`,
				audience: storedClient(db, { kind: "stack", id: "immich" })?.id ?? "",
				typ: "neod-app+jwt",
				algorithms: ["ES256"],
				currentDate: new Date(T0),
			},
		);
		expect(payload.preferred_username).toBe("owner");

		// the address leads elsewhere and Caddy has not taken that: the route it holds was built for another place
		new RouteStore(db, () => T0).put({
			owner: { kind: "stack", id: "immich" },
			label: "immich",
			upstream: {
				host: "172.30.1.3",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
			access: { kind: "any" },
		});
		const held = await atCheck(cookiesOf(done));
		expect(held.status).toBe(503);
		expect(held.body).toContain("has not loaded it yet");
		expect(held.headers["remote-user"]).toBeUndefined();
		expect(held.headers["x-neo-jwt-assertion"]).toBeUndefined();
	}, 30_000);

	test("the overview says so when the gateway does not load its configuration", async () => {
		(host.caddy as MockCaddy).load = async () => {
			throw new NeoError("UNAVAILABLE", "Caddy refused the configuration");
		};
		await start(["home", "gateway", "app-login"]);
		const session = sessionOn(db, "lan", T0);
		const listed = async () => {
			const answer = await (app as FastifyInstance).inject({
				url: "/trpc/attention.list",
				headers: { host: "127.0.0.1:8080", cookie: session.cookie },
			});
			const data = answer.json().result?.data as { id: string }[] | undefined;
			return (data ?? []).map((item) => item.id);
		};
		await vi.waitFor(async () =>
			expect(await listed()).toContain("app-login-gateway"),
		);
	}, 30_000);

	test("a key that left the list is taken away at the start", async () => {
		db.insert(appPassKey)
			.values({
				id: "gone",
				publicJwk: "{}",
				createdAt: 1,
				signsFrom: 1,
				retiredAt: T0 - 1,
			})
			.run();
		await start(["home", "gateway", "app-login"]);
		expect(db.select().from(appPassKey).all()).toEqual([]);
	});

	test("the gateway serves the sign-in host and guards the app", async () => {
		await start(["home", "gateway", "app-login"]);
		const routes = await loadedRoutes();
		const byHost = (name: string) =>
			routes.find((r) => r.match?.[0]?.host?.[0] === name);
		expect(JSON.stringify(byHost(LOGIN))).toContain(`unix/${signIn}`);
		expect(JSON.stringify(byHost(APP))).toContain("X-Neo-Uri");
	}, 30_000);

	test("the check of a public address is served and refuses a name it does not know", async () => {
		await start(["home", "gateway", "app-login"]);
		const answer = await via(check, "/check/public", {
			"x-neo-listener": "svc-auth",
			"x-forwarded-host": "music.example.com",
			"x-forwarded-for": "203.0.113.5",
		});
		expect(answer.status).toBe(403);
		expect(answer.body).toContain("This app was not opened");
	}, 30_000);

	test("a public name is let through only by a route built for where it leads", async () => {
		const hostname = "music.example.com";
		const upstream = {
			host: "172.30.1.2",
			port: 80,
			scheme: "http" as const,
			tlsInsecure: false,
		};
		// stacks as the stack store reads them
		const readable = {
			autoDeploy: { mode: "manual", pollMinutes: 5 },
			hooks: { pre: "", post: "" },
		} as unknown as Partial<typeof stack.$inferInsert>;
		db.insert(stack)
			.values({
				id: "music",
				name: "music",
				sourceKind: "inline",
				source: { kind: "inline" },
				tags: [],
				autoDeploy: {},
				restartPolicy: "unless-stopped",
				hooks: {},
				limits: {},
				createdAt: 1,
				updatedAt: 1,
			} as unknown as typeof stack.$inferInsert)
			.run();
		db.insert(stackIp)
			.values({ stackId: "music", service: "web", ip: upstream.host })
			.run();
		db.insert(publicHostname)
			.values({
				id: "h1",
				kind: "stack",
				stackId: "music",
				hostname,
				zone: "example.com",
				service: "web",
				port: upstream.port,
				access: { mode: "access", emails: ["sam@example.com"] },
				createdAt: 1,
			})
			.run();
		// what the Cloudflare side hands the gateway for the tunnel
		db.insert(setting)
			.values({
				key: "gateway.tunnel",
				value: {
					input: {
						port: 8444,
						ingressPort: 8091,
						hooksHostname: null,
						panelHostname: null,
						routes: [
							{
								host: hostname,
								to: { kind: "upstream", upstream },
								pathPrefix: null,
								cloudflareAccess: true,
								check: { tellApp: false },
							},
						],
					},
				},
				updatedAt: T0,
			})
			.run();
		await start(["home", "docker", "gateway", "app-login"], () =>
			db.update(stack).set(readable).run(),
		);
		await loadedRoutes();
		const caddy = host.caddy as MockCaddy;
		const says = /"X-Neo-Leads-To":\["([^"]+)"\]/.exec(
			JSON.stringify(((await caddy.config()) as any).apps.http.servers.tunnel),
		)?.[1] as string;
		expect(says).toMatch(/^h1\./);
		const ask = () =>
			via(check, "/check/public", {
				"x-neo-listener": "svc-auth",
				"x-forwarded-host": hostname,
				"x-forwarded-for": "203.0.113.5",
				"x-neo-leads-to": says,
			});
		// past the hold, to the next question: Cloudflare is not set up here
		expect((await ask()).status).toBe(403);
		db.update(publicHostname).set({ port: 81 }).run();
		expect((await ask()).status).toBe(503);
	}, 30_000);

	test("a guest the list names as removed is removed again at the start", async () => {
		const { state } = listedGuest();
		await start(["home", "gateway", "app-login"]);
		expect(state()).toBe("removed");
	}, 30_000);

	test("the desktop's access change asks for the password before it switches a sign-in on beside a name for anyone", async () => {
		db.insert(stack)
			.values({
				id: "music",
				name: "music",
				sourceKind: "inline",
				source: { kind: "inline" },
				tags: [],
				autoDeploy: {},
				restartPolicy: "unless-stopped",
				hooks: {},
				limits: {},
				createdAt: 1,
				updatedAt: 1,
			} as unknown as typeof stack.$inferInsert)
			.run();
		db.insert(stackIp)
			.values({ stackId: "music", service: "web", ip: "172.30.1.3" })
			.run();
		db.insert(stackExposure)
			.values({
				id: "m1m1m1m1m1m1",
				stackId: "music",
				label: "music",
				service: "web",
				port: 80,
				access: { kind: "any" },
				auth: "neo",
				updatedAt: T0,
			})
			.run();
		db.insert(publicHostname)
			.values({
				id: "h1",
				kind: "stack",
				stackId: "music",
				hostname: "music.example.com",
				zone: "example.com",
				service: "web",
				port: 80,
				access: { mode: "public" },
				createdAt: 1,
			})
			.run();
		await start(
			["home", "docker", "gateway", "desktop", "desktop.services", "app-login"],
			// stacks as the stack store reads them
			() =>
				db
					.update(stack)
					.set({
						autoDeploy: { mode: "manual", pollMinutes: 5 },
						hooks: { pre: "", post: "" },
					} as unknown as Partial<typeof stack.$inferInsert>)
					.run(),
			// a certificate, without which nothing is newly set to the sign-in
			async () => ({
				issuer: "Test CA",
				notAfter: 1_900_000_000_000,
				sans: ["*.lab.example.test"],
			}),
		);
		const routes = () => new RouteStore(db, () => T0).list();
		await vi.waitFor(
			() => expect(routes().map((r) => r.label)).toContain("music"),
			{ timeout: 10_000 },
		);
		const session = sessionOn(db, "lan", T0);
		const answer = await (app as FastifyInstance).inject({
			method: "POST",
			url: "/trpc/desktop.services.setAuth",
			headers: {
				host: "127.0.0.1:8080",
				origin: "http://127.0.0.1:8080",
				cookie: session.cookie,
				"x-neo-csrf": session.csrf,
				"content-type": "application/json",
			},
			payload: JSON.stringify({
				routeId: routes().find((r) => r.label === "music")?.id,
				auth: "login",
			}),
		});
		// asked, not refused: the router hands its password step on to the stack's publishing
		expect(answer.body).toContain("Send widen: true (your password is asked)");
	}, 30_000);

	test("/oidc is a 404", async () => {
		await start(["home", "gateway", "app-login"]);
		const answer = await (app as FastifyInstance).inject({
			url: "/oidc/authorize",
			headers: { host: "127.0.0.1:8080" },
		});
		expect(answer.statusCode).toBe(404);
	}, 30_000);
});

describe("without the feature app-login", () => {
	test("no sign-in socket, no route of a sign-in host, no hop, and a login address stays closed", async () => {
		await start(["home", "gateway", "desktop", "desktop.services"]);
		expect(existsSync(signIn)).toBe(false);
		const routes = await loadedRoutes();
		expect(JSON.stringify(routes)).not.toContain(LOGIN);
		const answer = await atCheck();
		expect(answer.status).toBe(401);
		expect(answer.headers.location).toBeUndefined();
		const hop = await (app as FastifyInstance).inject({
			url: "/app-login/confirm?hop=x",
			headers: { host: "127.0.0.1:8080" },
		});
		expect(hop.statusCode).toBe(404);
		const elsewhere = await via(check, "/check/public", {
			"x-neo-listener": "svc-auth",
			"x-forwarded-host": "music.example.com",
		});
		expect(elsewhere.status).toBe(404);
	}, 30_000);

	test("rules made by hand in Cloudflare are not named without the feature", async () => {
		const outside = vi
			.spyOn(CloudflareService.prototype, "outsideRules")
			.mockReturnValue([
				{
					id: "cloudflare-outside:x",
					level: "warn",
					title: "A rule",
					detail: "A rule.",
					href: null,
				},
			]);
		try {
			// the app's stack as the stack store reads it
			await start(["home", "gateway", "docker", "docker.tunnel"], () =>
				db
					.update(stack)
					.set({
						autoDeploy: { mode: "manual", pollMinutes: 5 },
						hooks: { pre: "", post: "" },
					} as unknown as Partial<typeof stack.$inferInsert>)
					.run(),
			);
			const session = sessionOn(db, "lan", T0);
			const answer = await (app as FastifyInstance).inject({
				url: "/trpc/attention.list",
				headers: { host: "127.0.0.1:8080", cookie: session.cookie },
			});
			expect(answer.statusCode).toBe(200);
			expect(answer.body).not.toContain("cloudflare-outside");
		} finally {
			outside.mockRestore();
		}
	}, 30_000);

	test("without the feature there are no keys and none are made", async () => {
		await start(["home", "gateway", "desktop", "desktop.services"]);
		await atCheck();
		const panel = await (app as FastifyInstance).inject({
			url: "/.well-known/jwks.json",
			headers: { host: "127.0.0.1:8080" },
		});
		expect(panel.statusCode === 200 && panel.body.includes('"keys"')).toBe(
			false,
		);
		expect(db.select().from(appPassKey).all()).toEqual([]);
	}, 30_000);

	test("without the feature no list is written or read", async () => {
		const { file, state, listed } = listedGuest();
		await start(["home", "gateway", "desktop", "desktop.services"]);
		expect(state()).toBe("active");
		expect(readFileSync(file, "utf8")).toBe(listed);
	}, 30_000);
});

/** A database in a folder, with an active guest whom the list beside it names as removed: as after a restore. */
function listedGuest() {
	db.$client.close();
	db = openDb(join(dir, "neo.db"));
	runMigrations(db);
	const id = "a".repeat(32);
	db.insert(appPerson)
		.values({
			id,
			kind: "guest",
			shortName: "robin",
			email: "robin@example.com",
			displayName: "Robin",
			state: "active",
			createdAt: T0,
			updatedAt: T0,
		})
		.run();
	const file = join(dir, "app-login-gone.json");
	const listed = JSON.stringify({
		version: 1,
		gone: [
			{ id, email: "robin@example.com", shortName: "robin", state: "removed" },
		],
	});
	writeFileSync(file, listed);
	const state = () =>
		db.select().from(appPerson).where(eq(appPerson.id, id)).get()?.state;
	return { file, state, listed };
}

describe("the socket for the public sign-in", () => {
	const api = () => join(dir, "signin.sock");
	const config = () => via(api(), "/config", {});
	const startNamed = (features: string[]) =>
		start(features, undefined, undefined, () => "signin.example.test");

	test("with the feature off no socket is made", async () => {
		await startNamed(["home", "gateway", "app-login"]);
		expect(existsSync(api())).toBe(false);
	});

	test("without app-login there is none either", async () => {
		await start(["home", "gateway", "app-login.provider"]);
		expect(existsSync(api())).toBe(false);
	});

	test("with the feature it listens, and has nothing to say before a name is published", async () => {
		await start(["home", "gateway", "app-login", "app-login.provider"]);
		expect(statSync(api()).mode & 0o777).toBe(0o660);
		expect((await config()).status).toBe(404);
	});

	test("a socket that cannot be made does not keep neod from starting", async () => {
		// nothing can be made below a file, as neod can make nothing below /run
		writeFileSync(join(dir, "blocked"), "");
		await start(
			["home", "gateway", "app-login", "app-login.provider"],
			undefined,
			undefined,
			undefined,
			join(dir, "blocked", "neo-signin", "api.sock"),
		);
		expect((await app?.inject("/api/health"))?.statusCode).toBeDefined();
		expect((await atSignIn("/")).status).toBeLessThan(500);
	});

	test("a name published for it is served to neo-signin-public's socket and said to it, with the feature only", async () => {
		db.insert(publicHostname)
			.values({
				id: "s1",
				kind: "signin",
				hostname: "signin.example.test",
				zone: "example.test",
				access: { mode: "public" },
				dnsState: "ok",
				createdAt: 1,
			})
			.run();
		const tunnel = async () => {
			const caddy = host.caddy as MockCaddy;
			return JSON.stringify(
				((await caddy.config()) as any)?.apps?.http?.servers?.tunnel ?? null,
			);
		};
		const run = (features: string[]) =>
			start(features, undefined, undefined, undefined, api(), 8091);

		await run(["home", "docker", "gateway", "app-login"]);
		await loadedRoutes();
		expect(await tunnel()).not.toContain("neo-signin-public");
		await app?.close();
		app = undefined;
		db.delete(owner).run();
		db.delete(setting).run();
		db.delete(stack).run();
		db.delete(appClient).run();
		db.delete(gatewayRoute).run();

		await run(["home", "docker", "gateway", "app-login", "app-login.provider"]);
		await vi.waitFor(
			async () =>
				expect(await tunnel()).toContain("unix//run/neo-signin-public.sock"),
			{ timeout: 10_000 },
		);
		expect(JSON.parse((await config()).body)).toMatchObject({
			hostname: "signin.example.test",
		});
	}, 60_000);

	test("it asks for passkeys of the base domain once there is a name", async () => {
		await startNamed(["home", "gateway", "app-login", "app-login.provider"]);
		const answer = await new Promise<{ status: number; body: string }>(
			(resolve, reject) => {
				const req = request(
					{
						socketPath: api(),
						path: "/passkey/options",
						method: "POST",
						headers: { "content-type": "application/json" },
					},
					(res) => {
						let body = "";
						res.on("data", (c) => {
							body += c;
						});
						res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
					},
				);
				req.on("error", reject);
				req.end(JSON.stringify({ interaction: "one" }));
			},
		);
		expect(answer.status).toBe(200);
		expect(JSON.parse(answer.body).options).toMatchObject({
			rpId: "example.test",
			userVerification: "required",
		});
	}, 30_000);

	test("the overview names an app nobody may use and many refused sign-ins", async () => {
		await startNamed(["home", "gateway", "app-login", "app-login.provider"]);
		db.insert(oidcClient)
			.values({
				id: "photos-app",
				name: "Photos",
				redirectUris: ["https://photos.example.com/callback"],
				createdAt: T0,
			})
			.run();
		const session = sessionOn(db, "lan", T0);
		const listed = async () => {
			const answer = await (app as FastifyInstance).inject({
				url: "/trpc/attention.list",
				headers: { host: "127.0.0.1:8080", cookie: session.cookie },
			});
			const data = answer.json().result?.data as { id: string }[] | undefined;
			return (data ?? []).map((item) => item.id);
		};
		expect(await listed()).toContain("app-login-signin-unused:photos-app");
		expect(await listed()).not.toContain("app-login-signin-refused");
		const refused = () =>
			new Promise<number>((resolve, reject) => {
				const req = request(
					{
						socketPath: api(),
						path: "/passkey/verify",
						method: "POST",
						headers: { "content-type": "application/json" },
					},
					(res) => {
						res.resume();
						res.on("end", () => resolve(res.statusCode ?? 0));
					},
				);
				req.on("error", reject);
				req.end(
					JSON.stringify({
						interaction: "none",
						client: "photos-app",
						response: {},
					}),
				);
			});
		for (let n = 0; n < 20; n += 1) expect(await refused()).toBe(403);
		expect(await listed()).toContain("app-login-signin-refused");
	}, 30_000);

	test("with a name it gives the configuration, the gateway's base domain as the passkey domain", async () => {
		await startNamed(["home", "gateway", "app-login", "app-login.provider"]);
		const answer = await config();
		expect(answer.status).toBe(200);
		expect(JSON.parse(answer.body)).toMatchObject({
			hostname: "signin.example.test",
			rpId: "example.test",
			clients: [],
		});
		await app?.close();
		app = undefined;
		await expect(config()).rejects.toThrow();
	});
});
