import { createHost, createMockHelperHandle } from "@neo/host";
import { afterEach, describe, expect, test, vi } from "vitest";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { tokenContext } from "../api-tokens/session.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { LookStore } from "../look/store.js";
import { appRouter } from "./index.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	const clock = { t: T0 };
	const auth = createAuth(db, { now: () => clock.t });
	const helper = createMockHelperHandle({ now: () => clock.t });
	const app = await createApp({
		db,
		auth,
		host: { ...createHost({ NEO_HOST: "mock" }), helper },
		clock: () => clock.t,
		config: {
			origins: [ORIGIN],
			features: [],
			version: "0.4.2-abc1234",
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
	return { app, cookie, db };
}

describe("host.info", () => {
	test("tells who the server is: name, OS, kernel, zone, uptime and the neod version", async () => {
		const { app, cookie } = await setup();
		const res = await app.inject({
			method: "GET",
			url: "/trpc/host.info",
			headers: { cookie },
		});
		expect(res.statusCode, res.body).toBe(200);
		const data = res.json().result.data;
		expect(Object.keys(data).sort()).toEqual(
			[
				"hostname",
				"kernel",
				"neoVersion",
				"os",
				"timeZone",
				"uptimeSeconds",
			].sort(),
		);
		expect(typeof data.hostname).toBe("string");
		expect(typeof data.os).toBe("string");
		expect(typeof data.kernel).toBe("string");
		expect(data.kernel.length).toBeGreaterThan(0);
		expect(typeof data.timeZone).toBe("string");
		expect(Number.isInteger(data.uptimeSeconds)).toBe(true);
		expect(data.uptimeSeconds).toBeGreaterThanOrEqual(0);
		expect(data.neoVersion).toBe("0.4.2-abc1234");
	});

	test("adds the name the owner gave this server, and keeps the network name", async () => {
		const { app, cookie, db } = await setup();
		new LookStore(db).renameLocal({ name: "Attic", color: "blue" }, "neo-host");
		const res = await app.inject({
			method: "GET",
			url: "/trpc/host.info",
			headers: { cookie },
		});
		const data = res.json().result.data;
		expect(data.name).toBe("Attic");
		expect(data.hostname).not.toBe("Attic");
	});

	test("needs a signed-in session", async () => {
		const { app } = await setup();
		const res = await app.inject({ method: "GET", url: "/trpc/host.info" });
		expect(res.statusCode).toBe(401);
	});
});

describe("who may change the time zone, the clock and the name", () => {
	const call = vi.fn();
	// only what stands before the handler: the session, and the helper that must never be asked
	const base = {
		deps: {
			auth: { isActive: () => true, anyLive: () => true },
			clock: () => T0,
			host: { helper: { call } },
		},
		services: { apiTokens: { isActive: () => true, get: () => null } },
		session: { id: "s1", ownerId: "owner1" },
		csrf: { valid: () => true, token: () => "t" },
		csrfHeader: "t",
		ip: "127.0.0.1",
	} as unknown as Context;
	const changes = {
		"host.timezone.set": (c: ReturnType<typeof appRouter.createCaller>) =>
			c.host.timezone.set({ zone: "Asia/Tokyo" }),
		"host.ntp.set": (c: ReturnType<typeof appRouter.createCaller>) =>
			c.host.ntp.set({ enabled: false }),
		"host.name.set": (c: ReturnType<typeof appRouter.createCaller>) =>
			c.host.name.set({ name: "attic" }),
	};
	const callers: [string, Context, string][] = [
		["an API token", tokenContext(base, { id: "t1", name: "ci" }), "FORBIDDEN"],
		["the Assistant", { ...base, assistant: { chatId: "c1" } }, "FORBIDDEN"],
		["a caller without a session", { ...base, session: null }, "UNAUTHORIZED"],
	];

	for (const [procedure, change] of Object.entries(changes))
		test.each(callers)(
			`${procedure} is refused to %s`,
			async (_, context, code) => {
				await expect(
					change(appRouter.createCaller(context)),
				).rejects.toMatchObject({ code });
				expect(call).not.toHaveBeenCalled();
			},
		);
});
