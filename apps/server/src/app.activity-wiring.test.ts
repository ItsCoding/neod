import { createHost } from "@neo/host";
import type { FeatureId } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../test/signin.js";
import { createApp } from "./app.js";
import { type Auth, createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { activityEvent, setting } from "./db/schema.js";

// What createApp does with the Activity app: the service exists with the feature, samples when the app is ready, stops when it
// closes, and the version change of a start is an event.

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

async function start(
	features: FeatureId[],
	version = "1.0.0",
	db = openDb(":memory:"),
) {
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0 });
	const app = await createApp({
		db,
		auth,
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => T0,
		config: { origins: [ORIGIN], features, version, cookieSecure: "false" },
	});
	closers.push(async () => {
		await app.close();
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD).catch(() => {});
	await app.ready();
	return { app, auth, db };
}

async function cookieOf(
	app: Awaited<ReturnType<typeof start>>["app"],
	auth: Auth,
) {
	const res = await app.inject({
		method: "POST",
		url: "/trpc/auth.login",
		headers: {
			origin: ORIGIN,
			"content-type": "application/json",
			cookie: knownDevice(auth),
		},
		payload: JSON.stringify({ password: PASSWORD }),
	});
	return sessionCookieOf(res.headers["set-cookie"]) as string;
}

describe("the activity feature", () => {
	test("with the feature on, the system numbers come from the mock host's driver", async () => {
		const { app, auth } = await start([
			"home",
			"activity",
			"docker",
			"machines",
		]);
		const res = await app.inject({
			url: "/trpc/activity.system",
			headers: { cookie: await cookieOf(app, auth) },
		});
		expect(res.statusCode).toBe(200);
		expect(res.json().result.data.cpuCount).toBeGreaterThan(0);
	});

	test("with the feature off there is no service and no router", async () => {
		const { app, auth } = await start(["home"]);
		const res = await app.inject({
			url: "/trpc/activity.system",
			headers: { cookie: await cookieOf(app, auth) },
		});
		expect(res.statusCode).toBe(404);
	});

	test("the first start records the version, a later one with another version writes an upgrade event", async () => {
		const first = await start(["home", "activity"], "1.0.0-aaa");
		await first.app.close();
		expect(first.db.select().from(activityEvent).all()).toEqual([]);
		expect(
			first.db
				.select()
				.from(setting)
				.where(eq(setting.key, "activity.lastVersion"))
				.get()?.value,
		).toBe("1.0.0-aaa");
		const again = await start(["home", "activity"], "1.1.0-bbb", first.db);
		const events = again.db.select().from(activityEvent).all();
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			kind: "upgrade",
			title: "neod was updated to 1.1.0-bbb",
		});
	});
});
