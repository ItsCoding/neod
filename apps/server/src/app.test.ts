import type { AddressInfo } from "node:net";
import { createHost } from "@neo/host";
import type { FeatureId } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, test } from "vitest";
import WebSocket from "ws";
import { knownDevice, sessionCookieOf } from "../test/signin.js";
import { createApp } from "./app.js";
import { type Auth, createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import type { AppConfig } from "./context.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** The Auth behind each app of a test: a sign-in needs a known device, made with it. */
const authOf = new WeakMap<FastifyInstance, Auth>();

async function setup(
	features: FeatureId[] = ["home"],
	config: Partial<AppConfig> = {},
) {
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0 });
	const app = await createApp({
		db,
		auth,
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => T0,
		config: {
			origins: [ORIGIN],
			features,
			version: "9.9.9",
			cookieSecure: "false",
			...config,
		},
	});
	authOf.set(app, auth);
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	return { app, db };
}

// tRPC's own wire format: a query is a GET with the input in `?input=`, a mutation a POST with the input as the body.
const trpc = (
	app: FastifyInstance,
	path: string,
	opts: {
		method?: "GET" | "POST";
		origin?: string;
		cookie?: string;
		csrf?: string;
		body?: unknown;
	} = {},
) =>
	app.inject({
		method: opts.method ?? "GET",
		url: `/trpc/${path}`,
		headers: {
			...(opts.origin ? { origin: opts.origin } : {}),
			...(opts.cookie ? { cookie: opts.cookie } : {}),
			...(opts.csrf ? { "x-neo-csrf": opts.csrf } : {}),
			...(opts.method === "POST" ? { "content-type": "application/json" } : {}),
		},
		payload:
			opts.method === "POST" ? JSON.stringify(opts.body ?? {}) : undefined,
	});

async function signIn(app: FastifyInstance) {
	const res = await trpc(app, "auth.login", {
		method: "POST",
		origin: ORIGIN,
		// a new known browser each call, so two sign-ins are two sessions
		cookie: knownDevice(authOf.get(app) as Auth),
		body: { password: PASSWORD },
	});
	expect(res.statusCode).toBe(200);
	const cookie = sessionCookieOf(res.headers["set-cookie"]) as string;
	const { csrfToken } = res.json().result.data as { csrfToken: string };
	return { cookie, csrfToken };
}

const codeOf = (res: { json(): unknown }) =>
	(res.json() as { error: { data: { neoCode?: string } } }).error.data.neoCode;

describe("http", () => {
	test("/healthz is public and returns the version", async () => {
		const { app } = await setup();
		const res = await app.inject({ url: "/healthz" });
		expect(res.statusCode).toBe(200);
		const said = res.json();
		expect(said).toEqual({
			ok: true,
			version: "9.9.9",
			instance: expect.stringMatching(/^[0-9a-f-]{36}$/),
		});
		// the same neod says the same, another one something else
		expect((await app.inject({ url: "/healthz" })).json()).toEqual(said);
		const other = await setup();
		expect(
			(await other.app.inject({ url: "/healthz" })).json().instance,
		).not.toBe(said.instance);
	});

	test("every response carries a CSP", async () => {
		const { app } = await setup();
		const res = await app.inject({ url: "/healthz" });
		expect(res.headers["content-security-policy"]).toContain(
			"default-src 'self'",
		);
	});

	test("a mutation with a foreign Origin is 403", async () => {
		const { app } = await setup();
		const res = await trpc(app, "auth.login", {
			method: "POST",
			origin: "https://evil.test",
			body: { password: PASSWORD },
		});
		expect(res.statusCode).toBe(403);
	});

	test("a mutation without an Origin is 403, and a near-miss Origin too", async () => {
		const { app } = await setup();
		for (const origin of [undefined, `${ORIGIN}.evil.test`, `${ORIGIN}/`]) {
			const res = await trpc(app, "auth.login", {
				method: "POST",
				origin,
				body: { password: PASSWORD },
			});
			expect(res.statusCode).toBe(403);
		}
	});

	test("unauthenticated features.list is UNAUTHENTICATED", async () => {
		const { app } = await setup();
		const res = await trpc(app, "features.list");
		expect(res.statusCode).toBe(401);
		expect(codeOf(res)).toBe("UNAUTHENTICATED");
	});

	test("features.list returns the configured features once signed in", async () => {
		const { app } = await setup(["home", "terminal"]);
		const { cookie } = await signIn(app);
		const res = await trpc(app, "features.list", { cookie });
		expect(res.json().result.data).toEqual(["home", "terminal"]);
	});

	test("login with a wrong password says so and sets no cookie", async () => {
		const { app } = await setup();
		const res = await trpc(app, "auth.login", {
			method: "POST",
			origin: ORIGIN,
			body: { password: "wrong wrong wrong" },
		});
		expect(res.statusCode).toBe(401);
		expect(res.json().error.message).toBe("Invalid credentials");
		expect(res.headers["set-cookie"]).toBeUndefined();
	});

	test("repeated wrong passwords from one IP lock that IP out", async () => {
		const { app } = await setup();
		let last: Awaited<ReturnType<typeof trpc>> | undefined;
		for (let i = 0; i < 6; i++) {
			last = await trpc(app, "auth.login", {
				method: "POST",
				origin: ORIGIN,
				body: { password: "wrong wrong wrong" },
			});
		}
		expect(last?.statusCode).toBe(403);
		expect(codeOf(last as never)).toBe("FORBIDDEN");
	});

	test("10 parallel wrong logins from one IP: at least 5 are locked out with 403", async () => {
		const { app } = await setup();
		const results = await Promise.all(
			Array.from({ length: 10 }, () =>
				trpc(app, "auth.login", {
					method: "POST",
					origin: ORIGIN,
					body: { password: "wrong wrong wrong" },
				}),
			),
		);
		const statuses = results.map((r) => r.statusCode);
		expect(statuses.filter((s) => s === 403).length).toBeGreaterThanOrEqual(5);
		expect(statuses.filter((s) => s === 401)).toHaveLength(5);
	});

	test("a batch with more than one auth.login is refused before any password is checked", async () => {
		const { app, db } = await setup();
		const res = await app.inject({
			method: "POST",
			url: "/trpc/auth.login,auth.login,auth.login?batch=1",
			headers: { origin: ORIGIN, "content-type": "application/json" },
			payload: JSON.stringify({
				0: { password: "wrong one one" },
				1: { password: "wrong two two" },
				2: { password: "wrong three" },
			}),
		});
		expect(res.statusCode).toBe(400);
		const failures = db.$client
			.prepare("select count(*) as n from audit where action = 'login.failure'")
			.get() as { n: number };
		expect(failures.n).toBe(0);
	});

	test("the one-login rule judges the matched route: a percent-encoded /trpc is refused like /trpc", async () => {
		const { app, db } = await setup();
		for (const url of [
			"/%74rpc/auth.login,auth.login?batch=1",
			"/trpc/auth%2Elogin%2Cauth.login?batch=1",
		]) {
			const res = await app.inject({
				method: "POST",
				url,
				headers: { origin: ORIGIN, "content-type": "application/json" },
				payload: JSON.stringify({
					0: { password: "wrong one one" },
					1: { password: "wrong two two" },
				}),
			});
			expect(res.statusCode, url).toBe(400);
		}
		const failures = db.$client
			.prepare("select count(*) as n from audit where action = 'login.failure'")
			.get() as { n: number };
		expect(failures.n).toBe(0);
	});

	test("an encoded /trpc answer is never cached either", async () => {
		const { app } = await setup();
		const res = await app.inject({
			method: "GET",
			url: "/%74rpc/auth.status",
		});
		expect(res.headers["cache-control"]).toBe("no-store");
	});

	test("a batch with one auth.login still works", async () => {
		const { app } = await setup();
		const res = await app.inject({
			method: "POST",
			url: "/trpc/auth.login?batch=1",
			headers: { origin: ORIGIN, "content-type": "application/json" },
			payload: JSON.stringify({ 0: { password: PASSWORD } }),
		});
		expect(res.statusCode).toBe(200);
	});

	test("auth.status is public and says whether the owner still has to be created", async () => {
		const { app, db } = await setup();
		db.$client.prepare("delete from owner").run();
		expect((await trpc(app, "auth.status")).json().result.data).toEqual({
			needsSetup: true,
			// what the sign-in page needs to know about this request's network
			network: "lan",
			signin: {
				allowed: true,
				newDevices: "device-button",
				idleMinutes: null,
				maxHours: 168,
				passkeyOnly: false,
			},
			totp: false,
			// no names yet, so no RP and no passkey can work
			passkeys: {
				rpId: null,
				usable: false,
				passwordOff: false,
				passwordless: false,
				withCode: false,
			},
		});
		await createAuth(db, { now: () => T0 }).setupWithToken(
			issueSetupToken(db, T0),
			PASSWORD,
		);
		expect((await trpc(app, "auth.status")).json().result.data).toMatchObject({
			needsSetup: false,
			network: "lan",
		});
	});

	test("host.info needs a session and returns hostname, os and time zone", async () => {
		const { app } = await setup();
		expect((await trpc(app, "host.info")).statusCode).toBe(401);
		const { cookie } = await signIn(app);
		const info = (await trpc(app, "host.info", { cookie })).json().result.data;
		expect(info).toEqual({
			hostname: expect.any(String),
			os: expect.any(String),
			kernel: expect.any(String),
			uptimeSeconds: expect.any(Number),
			neoVersion: expect.any(String),
			timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		});
		expect(info.hostname.length).toBeGreaterThan(0);
		expect(info.os.length).toBeGreaterThan(0);
	});

	test("auth.me is null when signed out and has a CSRF token when signed in", async () => {
		const { app } = await setup();
		expect((await trpc(app, "auth.me")).json().result.data).toBeNull();
		const { cookie, csrfToken } = await signIn(app);
		const me = await trpc(app, "auth.me", { cookie });
		expect(me.json().result.data).toEqual({ csrfToken });
	});

	test("a mutation without the CSRF header is rejected, with it it goes through", async () => {
		const { app } = await setup();
		const { cookie, csrfToken } = await signIn(app);
		const missing = await trpc(app, "auth.logout", {
			method: "POST",
			origin: ORIGIN,
			cookie,
		});
		expect(missing.statusCode).toBe(403);
		expect(codeOf(missing)).toBe("FORBIDDEN");
		const wrong = await trpc(app, "auth.logout", {
			method: "POST",
			origin: ORIGIN,
			cookie,
			csrf: `${csrfToken.startsWith("0") ? "1" : "0"}${csrfToken.slice(1)}`,
		});
		expect(wrong.statusCode).toBe(403);
		const ok = await trpc(app, "auth.logout", {
			method: "POST",
			origin: ORIGIN,
			cookie,
			csrf: csrfToken,
		});
		expect(ok.statusCode).toBe(200);
		expect(ok.headers["set-cookie"]).toContain("Max-Age=0");
		// The session is revoked now.
		expect(
			(await trpc(app, "auth.me", { cookie })).json().result.data,
		).toBeNull();
	});

	test("a logout with the cookie of a session that already ended by time ends it on purpose (its CSRF token needed)", async () => {
		const { app } = await setup();
		const auth = authOf.get(app) as Auth;
		const device = knownDevice(auth);
		const loginOn = async () => {
			const res = await trpc(app, "auth.login", {
				method: "POST",
				origin: ORIGIN,
				cookie: device,
				body: { password: PASSWORD },
			});
			return {
				cookie: sessionCookieOf(res.headers["set-cookie"]) as string,
				csrfToken: (res.json().result.data as { csrfToken: string }).csrfToken,
			};
		};
		const old = await loginOn();
		// The device signs in again: the old session is replaced, an end by time.
		await loginOn();
		const id = auth.timedOutOf(old.cookie) as string;
		expect(auth.endedByTime(id)).toBe(true);
		const missing = await trpc(app, "auth.logout", {
			method: "POST",
			origin: ORIGIN,
			cookie: old.cookie,
		});
		expect(missing.statusCode).toBe(401);
		expect(auth.endedByTime(id)).toBe(true);
		const ok = await trpc(app, "auth.logout", {
			method: "POST",
			origin: ORIGIN,
			cookie: old.cookie,
			csrf: old.csrfToken,
		});
		expect(ok.statusCode).toBe(200);
		expect(ok.headers["set-cookie"]).toContain("Max-Age=0");
		expect(auth.endedByTime(id)).toBe(false);
		expect(auth.timedOutOf(old.cookie)).toBeNull();
	});

	describe("cookie Secure choice", () => {
		const HTTP_ORIGIN = "http://10.0.0.2:8080";
		const loginFrom = (app: FastifyInstance, origin: string) =>
			trpc(app, "auth.login", {
				method: "POST",
				origin,
				// the known device of this browser: its cookie has the name of the scheme it is used on
				cookie: knownDevice(
					authOf.get(app) as Auth,
					"Test browser",
					origin.startsWith("https:"),
				),
				body: { password: PASSWORD },
			});
		/** The session's `Set-Cookie` value (the sign-in also renews the device cookie, which comes first). */
		const sessionSetCookie = (res: { headers: Record<string, unknown> }) =>
			([] as string[])
				.concat(res.headers["set-cookie"] as string | string[])
				.find((value) => /^(__Host-)?neo_session=/.test(value)) as string;

		test("auto with a mixed origin list decides per request: https always gets __Host- and Secure", async () => {
			const { app } = await setup(["home"], {
				origins: [ORIGIN, HTTP_ORIGIN],
				cookieSecure: "auto",
			});
			const https = sessionSetCookie(await loginFrom(app, ORIGIN));
			expect(https).toMatch(
				/^__Host-neo_session=[0-9a-f]+; Path=\/; HttpOnly;/,
			);
			expect(https.split("; ")).toContain("Secure");
			expect(https.toLowerCase()).not.toContain("domain");

			const http = sessionSetCookie(await loginFrom(app, HTTP_ORIGIN));
			expect(http).toMatch(/^neo_session=/);
			expect(http).not.toContain("Secure");

			// both are accepted by the server
			for (const cookie of [https, http]) {
				const me = await trpc(app, "auth.me", {
					cookie: cookie.split(";")[0],
				});
				expect(me.json().result.data).not.toBeNull();
			}
		});

		test("auto with only https origins is always Secure; with only http origins never", async () => {
			const secure = await setup(["home"], { cookieSecure: "auto" });
			expect(sessionSetCookie(await loginFrom(secure.app, ORIGIN))).toMatch(
				/^__Host-neo_session=.*; Secure$/,
			);
			const plain = await setup(["home"], {
				origins: [HTTP_ORIGIN],
				cookieSecure: "auto",
			});
			const cookie = sessionSetCookie(await loginFrom(plain.app, HTTP_ORIGIN));
			expect(cookie).toMatch(/^neo_session=/);
			expect(cookie).not.toContain("Secure");
		});

		test("true and false override the origin list; logout clears the cookie it was given", async () => {
			const forced = await setup(["home"], {
				origins: [HTTP_ORIGIN],
				cookieSecure: "true",
			});
			expect(
				sessionSetCookie(await loginFrom(forced.app, HTTP_ORIGIN)),
			).toMatch(/^__Host-neo_session=.*; Secure$/);

			const mixed = await setup(["home"], {
				origins: [ORIGIN, HTTP_ORIGIN],
				cookieSecure: "auto",
			});
			const login = await loginFrom(mixed.app, ORIGIN);
			const { csrfToken } = login.json().result.data as { csrfToken: string };
			const out = await trpc(mixed.app, "auth.logout", {
				method: "POST",
				origin: ORIGIN,
				cookie: sessionCookieOf(login.headers["set-cookie"]),
				csrf: csrfToken,
			});
			expect(out.headers["set-cookie"]).toMatch(
				/^__Host-neo_session=;.*Max-Age=0; Secure$/,
			);
		});
	});

	test("the app wires the real disk guard: a disk the pool cannot hold is refused (M-10)", async () => {
		const { app } = await setup(["machines"]);
		const { cookie, csrfToken } = await signIn(app);
		const add = (sizeGiB: number) =>
			trpc(app, "machines.disks.add", {
				method: "POST",
				origin: ORIGIN,
				cookie,
				csrf: csrfToken,
				body: {
					name: "haos",
					sizeGiB,
					bus: "virtio",
					opId: "5f0c3c9e-8f1d-4a52-9d57-0d1b6f1e5a11",
				},
			});
		// the mock pool is 931 GB with 412 GB used and a 10 % reserve
		const refused = await add(500);
		expect(refused.statusCode).toBe(409);
		expect(JSON.stringify(refused.json())).toContain(
			"Not enough free disk space",
		);
		expect((await add(8)).statusCode).toBe(200);
	});

	test("a CSRF token of one session is no good for another", async () => {
		const { app } = await setup();
		const a = await signIn(app);
		const b = await signIn(app);
		expect(a.csrfToken).not.toBe(b.csrfToken);
		const res = await trpc(app, "auth.logout", {
			method: "POST",
			origin: ORIGIN,
			cookie: a.cookie,
			csrf: b.csrfToken,
		});
		expect(res.statusCode).toBe(403);
	});

	test("auth.setup with a bad token is UNAUTHENTICATED", async () => {
		const { app } = await setup();
		const res = await trpc(app, "auth.setup", {
			method: "POST",
			origin: ORIGIN,
			body: { token: "nope", password: PASSWORD },
		});
		expect(codeOf(res)).toBe("UNAUTHENTICATED");
	});

	test('an internal error returns "Internal error" with no stack', async () => {
		const { app, db } = await setup();
		const { cookie } = await signIn(app);
		db.$client.close(); // the next session lookup throws a database error
		const res = await trpc(app, "features.list", { cookie });
		expect(res.statusCode).toBe(500);
		const body = res.json();
		expect(body.error.message).toBe("Internal error");
		expect(body.error.data.stack).toBeUndefined();
		expect(res.body).not.toMatch(/sqlite|database|\.ts|at /i);
	});

	test('a failing plain route also returns "Internal error"', async () => {
		const { app } = await setup();
		app.get("/boom", async () => {
			throw new Error("secret detail /etc/passwd");
		});
		const res = await app.inject({ url: "/boom" });
		expect(res.statusCode).toBe(500);
		expect(res.json()).toEqual({ error: "Internal error" });
	});
});

describe("static files", () => {
	test("webDist is served with an SPA fallback, and /trpc keeps its 404", async () => {
		const { mkdtempSync, writeFileSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const dir = mkdtempSync(join(tmpdir(), "neo-web-"));
		writeFileSync(join(dir, "index.html"), "<html>neod</html>");
		writeFileSync(join(dir, "app.js"), "1");
		const db = openDb(":memory:");
		runMigrations(db);
		const app = await createApp({
			db,
			auth: createAuth(db, { now: () => T0 }),
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => T0,
			config: {
				origins: [ORIGIN],
				features: ["home"],
				version: "1",
				webDist: dir,
				cookieSecure: "false",
			},
		});
		cleanup.push(async () => {
			await app.close();
			db.$client.close();
		});
		expect((await app.inject({ url: "/app.js" })).body).toBe("1");
		const deep = await app.inject({ url: "/machines/abc" });
		expect(deep.statusCode).toBe(200);
		expect(deep.body).toBe("<html>neod</html>");
		expect((await app.inject({ url: "/trpc/nope.nope" })).statusCode).toBe(404);
	});

	// The browser asks for these without the session cookie (the install prompt, the home-screen icon): they are public
	// files of the web build, and the manifest has its own content type (native UI spec 8).
	test("the PWA manifest and its icons are served without a session", async () => {
		const { mkdirSync, mkdtempSync, writeFileSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const dir = mkdtempSync(join(tmpdir(), "neo-web-"));
		mkdirSync(join(dir, "icons"));
		writeFileSync(join(dir, "index.html"), "<html>neod</html>");
		writeFileSync(join(dir, "manifest.webmanifest"), '{"name":"neo"}');
		writeFileSync(join(dir, "icons", "icon-192.png"), "png");
		const db = openDb(":memory:");
		runMigrations(db);
		const app = await createApp({
			db,
			auth: createAuth(db, { now: () => T0 }),
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => T0,
			config: {
				origins: [ORIGIN],
				features: ["home"],
				version: "1",
				webDist: dir,
				cookieSecure: "false",
			},
		});
		cleanup.push(async () => {
			await app.close();
			db.$client.close();
		});
		const manifest = await app.inject({ url: "/manifest.webmanifest" });
		expect(manifest.statusCode).toBe(200);
		expect(manifest.headers["content-type"]).toMatch(
			/^application\/manifest\+json/,
		);
		expect(manifest.body).toBe('{"name":"neo"}');
		const icon = await app.inject({ url: "/icons/icon-192.png" });
		expect(icon.statusCode).toBe(200);
		expect(icon.headers["content-type"]).toMatch(/^image\/png/);
		expect(icon.body).toBe("png");
	});
});

describe("websocket", () => {
	async function listen() {
		const ctx = await setup();
		await ctx.app.listen({ port: 0, host: "127.0.0.1" });
		const { port } = ctx.app.server.address() as AddressInfo;
		return { ...ctx, url: `ws://127.0.0.1:${port}/trpc` };
	}

	const open = (url: string, headers: Record<string, string>) =>
		new Promise<{ ws: WebSocket } | { status: number }>((resolve, reject) => {
			const ws = new WebSocket(url, { headers });
			ws.on("open", () => resolve({ ws }));
			ws.on("unexpected-response", (req, res) => {
				req.destroy();
				resolve({ status: res.statusCode ?? 0 });
			});
			ws.on("error", reject);
			cleanup.push(() => ws.terminate());
		});

	const call = (ws: WebSocket, path: string) =>
		new Promise<{
			result?: { data: unknown };
			error?: { data: { neoCode?: string } };
		}>((resolve) => {
			ws.once("message", (m) => resolve(JSON.parse(m.toString())));
			ws.send(JSON.stringify({ id: 1, method: "query", params: { path } }));
		});

	test("an upgrade with a foreign Origin is refused", async () => {
		const { url } = await listen();
		expect(await open(url, { origin: "https://evil.test" })).toEqual({
			status: 403,
		});
	});

	test("an upgrade without an Origin is refused", async () => {
		const { url } = await listen();
		expect(await open(url, {})).toEqual({ status: 403 });
	});

	test("an upgrade from the allowed Origin without a cookie connects but is not signed in", async () => {
		const { url } = await listen();
		const opened = await open(url, { origin: ORIGIN });
		if (!("ws" in opened)) throw new Error("expected an open socket");
		const reply = await call(opened.ws, "features.list");
		expect(reply.error?.data.neoCode).toBe("UNAUTHENTICATED");
	});

	test("auth.login over a WebSocket is refused and creates no session or audit entry", async () => {
		const { url, db } = await listen();
		const opened = await open(url, { origin: ORIGIN });
		if (!("ws" in opened)) throw new Error("expected an open socket");
		const reply = await new Promise<{ error?: { data: { neoCode?: string } } }>(
			(resolve) => {
				opened.ws.once("message", (m) => resolve(JSON.parse(m.toString())));
				opened.ws.send(
					JSON.stringify({
						id: 1,
						method: "mutation",
						params: { path: "auth.login", input: { password: PASSWORD } },
					}),
				);
			},
		);
		expect(reply.error?.data.neoCode).toBe("INVALID");
		const count = (sql: string) =>
			(db.$client.prepare(sql).get() as { n: number }).n;
		expect(count("select count(*) as n from session")).toBe(0);
		expect(
			count("select count(*) as n from audit where action like 'login.%'"),
		).toBe(0);
	});

	test("an upgrade with the session cookie is signed in", async () => {
		const { app, url } = await listen();
		const { cookie } = await signIn(app);
		const opened = await open(url, { origin: ORIGIN, cookie });
		if (!("ws" in opened)) throw new Error("expected an open socket");
		const reply = await call(opened.ws, "features.list");
		expect(reply.result?.data).toEqual(["home"]);
	});
});

describe("request log", () => {
	test("never carries a query string, a cookie or an authorization header", async () => {
		const lines: string[] = [];
		const db = openDb(":memory:");
		runMigrations(db);
		const app = await createApp({
			db,
			auth: createAuth(db, { now: () => T0 }),
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => T0,
			logger: {
				stream: { write: (line: string) => void lines.push(line) },
			},
			config: {
				origins: [ORIGIN],
				features: ["home"],
				version: "9.9.9",
				cookieSecure: "false",
			},
		});
		cleanup.push(async () => {
			await app.close();
			db.$client.close();
		});
		await app.inject({
			url: "/setup?token=SECRETTOKEN",
			headers: {
				authorization: "Bearer SECRETAUTH",
				cookie: "neo_session=SECRETCOOKIE",
			},
		});
		const log = lines.join("");
		expect(log).toContain("incoming request");
		expect(log).toContain('"url":"/setup"');
		expect(log).not.toMatch(/SECRET/);
	});
});
