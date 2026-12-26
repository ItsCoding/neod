import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, createMockHelperHandle } from "@neo/host";
import { CONFIRM_MESSAGE, type FeatureId } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf, signIn } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { AppConfig, Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, owner } from "../db/schema.js";
import { appRouter } from "./index.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(
	features: FeatureId[] = ["docker"],
	config: Pick<AppConfig, "envFile" | "runningEnv"> = {},
) {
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
			...config,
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

describe("settings.checklist", () => {
	const read = async (c: Ctx) =>
		(await query(c, "settings.checklist.get")).json().result.data;
	const change = (c: Ctx, body: unknown) =>
		mutate(c, "settings.checklist.set", body);

	test("starts with nothing skipped and not hidden", async () => {
		expect(await read(await setup())).toEqual({ skipped: [], hidden: false });
	});

	test("keeps what is skipped, once, and takes it back", async () => {
		const c = await setup();
		await change(c, { skip: "tailscale" });
		await change(c, { skip: "tailscale" });
		const after = await change(c, { skip: "push" });
		expect(after.json().result.data).toEqual({
			skipped: ["tailscale", "push"],
			hidden: false,
		});
		await change(c, { unskip: "tailscale" });
		expect(await read(c)).toEqual({ skipped: ["push"], hidden: false });
	});

	test("Run setup again brings back what was skipped and hidden", async () => {
		const c = await setup();
		await change(c, { skip: "push" });
		await change(c, { hide: true });
		const answer = await change(c, { restart: true });
		expect(answer.json().result.data).toEqual({ skipped: [], hidden: false });
		expect(await read(c)).toEqual({ skipped: [], hidden: false });
		expect(
			c.db
				.select()
				.from(audit)
				.all()
				.filter((row) => row.action === "settings.checklist.restart"),
		).toHaveLength(1);
		expect((await change(c, { restart: false })).statusCode).toBe(400);
	});

	test("Run setup again opens nothing of the first setup", async () => {
		const c = await setup();
		await change(c, { restart: true });
		const status = await c.app.inject({
			method: "GET",
			url: "/trpc/auth.status",
		});
		expect(status.json().result.data.needsSetup).toBe(false);
		// no second account, also not with a token someone makes now
		const claim = await mutate(c, "auth.setup", {
			token: issueSetupToken(c.db, T0),
			password: "another password of the test",
		});
		expect(claim.statusCode).toBe(409);
		expect(c.db.select().from(owner).all()).toHaveLength(1);
	});

	test("stays hidden until Run setup again", async () => {
		const c = await setup();
		await change(c, { hide: true });
		expect((await read(c)).hidden).toBe(true);
		expect((await change(c, { hide: false })).statusCode).toBe(400);
		await change(c, { skip: "push" });
		expect((await read(c)).hidden).toBe(true);
		expect(
			c.db
				.select()
				.from(audit)
				.all()
				.filter((row) => row.action === "settings.checklist.hide"),
		).toHaveLength(1);
	});

	test("refuses an id it does not know and a change that says two things", async () => {
		const c = await setup();
		for (const body of [{ skip: "coffee" }, { skip: "push", hide: true }, {}])
			expect((await change(c, body)).statusCode).toBe(400);
		expect(await read(c)).toEqual({ skipped: [], hidden: false });
	});
});

describe("settings.env.get", () => {
	const CANARY = "s3cr3t-canary-value";
	const fileWith = (text: string) => {
		const dir = mkdtempSync(join(tmpdir(), "neo-settings-env-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const path = join(dir, "neo.env");
		writeFileSync(path, text);
		return path;
	};

	test("gives the harmless values and nothing of the others", async () => {
		const c = await setup([], {
			envFile: fileWith(`NEO_PORT=8080\n# ${CANARY}\nOTHER_KEY=${CANARY}\n`),
			runningEnv: { NEO_PORT: "8080", OTHER_KEY: CANARY },
		});
		const reply = await query(c, "settings.env.get");
		expect(reply.statusCode).toBe(200);
		expect(reply.body).not.toContain(CANARY);
		expect(reply.json().result.data.rows).toEqual([
			{
				key: "NEO_PORT",
				saved: "8080",
				running: "8080",
				hidden: false,
				unreadable: false,
				runningUnreadable: false,
				differs: false,
			},
			{
				key: "OTHER_KEY",
				saved: null,
				running: null,
				hidden: true,
				unreadable: false,
				runningUnreadable: false,
				differs: false,
			},
		]);
	});

	test("says that there is no file where the server was given none", async () => {
		const reply = await query(await setup(), "settings.env.get");
		expect(reply.body).toContain("There is no neo.env file on this server.");
	});

	test("is for the owner's own browser: neither an API token nor an Assistant run reads it", async () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const auth = createAuth(db, { now: () => T0 });
		await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
		const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
		if (!("session" in login)) throw new Error("expected a session");
		cleanup.push(() => void db.$client.close());
		const envFile = fileWith("NEO_PORT=8080\n");
		const callerOf = (over: Partial<Context> = {}) =>
			appRouter.createCaller({
				deps: {
					db,
					auth,
					clock: () => T0,
					config: { envFile, runningEnv: {}, features: ["settings"] },
				},
				services: { apiTokens: { isActive: () => true } },
				session: login.session,
				ip: "127.0.0.1",
				network: "lan",
				...over,
			} as unknown as Context);

		const owner = await callerOf().settings.env.get();
		expect(owner.rows.map((r) => r.key)).toEqual(["NEO_PORT"]);
		for (const over of [
			{ session: { ...login.session, tokenId: "tok" } },
			{ assistant: { chatId: "chat-1" } },
		])
			await expect(callerOf(over).settings.env.get()).rejects.toThrow(
				CONFIRM_MESSAGE,
			);
	});
});
