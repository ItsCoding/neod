import { createHost, createMockHelperHandle } from "@neo/host";
import type { FeatureId } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(features: FeatureId[] = ["docker"]) {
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
	const csrf = login.json().result.data.csrfToken as string;
	return { app, db, cookie, csrf, clock };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

const mutate = (c: Ctx, path: string, body: unknown) =>
	c.app.inject({
		method: "POST",
		url: `/trpc/${path}`,
		headers: {
			origin: ORIGIN,
			cookie: c.cookie,
			"x-neo-csrf": c.csrf,
			"content-type": "application/json",
		},
		payload: JSON.stringify(body),
	});

const query = (c: Ctx, path: string) =>
	c.app.inject({
		method: "GET",
		url: `/trpc/${path}`,
		headers: { cookie: c.cookie },
	});

const KEEP = { deployCount: 50, deployDays: 90, revisionsKept: 20 };

describe("settings.docker", () => {
	test("get returns today's values before anything is set", async () => {
		const c = await setup();
		const res = await query(c, "settings.docker.get");
		expect(res.statusCode, res.body).toBe(200);
		expect(res.json().result.data).toEqual(KEEP);
	});

	test("set persists the values, returns them and is audited", async () => {
		const c = await setup();
		const next = { deployCount: 12, deployDays: 45, revisionsKept: 7 };
		const res = await mutate(c, "settings.docker.set", next);
		expect(res.statusCode, res.body).toBe(200);
		expect(res.json().result.data).toEqual(next);
		const again = await query(c, "settings.docker.get");
		expect(again.json().result.data).toEqual(next);
		const rows = c.db
			.select()
			.from(audit)
			.all()
			.filter((r) => r.action === "settings.docker.set");
		expect(rows).toHaveLength(1);
	});

	test("set refuses values outside the bounds and changes nothing", async () => {
		const c = await setup();
		const res = await mutate(c, "settings.docker.set", {
			deployCount: 5,
			deployDays: 90,
			revisionsKept: 20,
		});
		expect(res.statusCode).toBe(400);
		const again = await query(c, "settings.docker.get");
		expect(again.json().result.data).toEqual(KEEP);
	});

	test("with the docker feature off both calls are refused and nothing is written", async () => {
		const c = await setup([]);
		const read = await query(c, "settings.docker.get");
		expect(read.statusCode).not.toBe(200);
		expect(read.body).toContain("This feature is not enabled");
		const write = await mutate(c, "settings.docker.set", {
			deployCount: 12,
			deployDays: 45,
			revisionsKept: 7,
		});
		expect(write.statusCode).not.toBe(200);
		expect(write.body).toContain("This feature is not enabled");
		const rows = c.db
			.select()
			.from(audit)
			.all()
			.filter((r) => r.action === "settings.docker.set");
		expect(rows).toHaveLength(0);
	});

	test("get needs a signed-in session", async () => {
		const c = await setup();
		const res = await c.app.inject({
			method: "GET",
			url: "/trpc/settings.docker.get",
		});
		expect(res.statusCode).toBe(401);
	});
});

const PRICE = { perKwh: 0.31, currency: "EUR" };
const priceAudit = (c: Ctx) =>
	c.db
		.select()
		.from(audit)
		.all()
		.filter((r) => r.action === "settings.activity.price.set");

describe("settings.activity.price", () => {
	test("get returns null before anything is set", async () => {
		const c = await setup(["activity"]);
		const res = await query(c, "settings.activity.price.get");
		expect(res.statusCode, res.body).toBe(200);
		expect(res.json().result.data).toBeNull();
	});

	test("set persists the price, returns it and writes an audit row without the sign-in secrets", async () => {
		const c = await setup(["activity"]);
		const res = await mutate(c, "settings.activity.price.set", PRICE);
		expect(res.statusCode, res.body).toBe(200);
		expect(res.json().result.data).toEqual(PRICE);
		const again = await query(c, "settings.activity.price.get");
		expect(again.json().result.data).toEqual(PRICE);
		const rows = priceAudit(c);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.target).toBe("0.31 EUR per kWh");
		expect(JSON.stringify(rows[0])).not.toContain(PASSWORD);
		expect(JSON.stringify(rows[0])).not.toContain(c.csrf);
	});

	test("set null removes the price and is audited as removed", async () => {
		const c = await setup(["activity"]);
		await mutate(c, "settings.activity.price.set", PRICE);
		const res = await mutate(c, "settings.activity.price.set", null);
		expect(res.statusCode, res.body).toBe(200);
		expect(res.json().result.data).toBeNull();
		const again = await query(c, "settings.activity.price.get");
		expect(again.json().result.data).toBeNull();
		const rows = priceAudit(c);
		expect(rows).toHaveLength(2);
		expect(rows[1]?.target).toBe("removed");
	});

	test("set refuses a negative price, a price above 100, an empty or 6-character currency and a currency with control characters, and changes nothing", async () => {
		const c = await setup(["activity"]);
		await mutate(c, "settings.activity.price.set", PRICE);
		for (const bad of [
			{ perKwh: -1, currency: "EUR" },
			{ perKwh: 100.5, currency: "EUR" },
			{ perKwh: 0.3, currency: "" },
			{ perKwh: 0.3, currency: "ABCDEF" },
			{ perKwh: 0.3, currency: "E\u0000R" },
			{ perKwh: 0.3, currency: "‮RUE" },
			{ perKwh: "0.3", currency: "EUR" },
			{ perKwh: 0.3, currency: "EUR", extra: 1 },
		]) {
			const res = await mutate(c, "settings.activity.price.set", bad);
			expect(res.statusCode, JSON.stringify(bad)).toBe(400);
		}
		const again = await query(c, "settings.activity.price.get");
		expect(again.json().result.data).toEqual(PRICE);
		expect(priceAudit(c)).toHaveLength(1);
	});

	test("with the activity feature off both calls are refused and nothing is written", async () => {
		const c = await setup(["docker"]);
		const read = await query(c, "settings.activity.price.get");
		expect(read.statusCode).not.toBe(200);
		expect(read.body).toContain("This feature is not enabled");
		const write = await mutate(c, "settings.activity.price.set", PRICE);
		expect(write.statusCode).not.toBe(200);
		expect(write.body).toContain("This feature is not enabled");
		expect(priceAudit(c)).toHaveLength(0);
	});

	test("get needs a signed-in session", async () => {
		const c = await setup(["activity"]);
		const res = await c.app.inject({
			method: "GET",
			url: "/trpc/settings.activity.price.get",
		});
		expect(res.statusCode).toBe(401);
	});
});
