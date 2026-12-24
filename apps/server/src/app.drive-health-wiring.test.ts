import { createHost } from "@neo/host";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../test/signin.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";

// The drive health inside the real app on the mock host: it is there without any feature, the procedure is mapped, and it starts
// and stops with the app.

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

describe("drive health in the app", () => {
	test("disk.health.list answers for this box, without any feature", async () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const auth = createAuth(db, { now: () => Date.now() });
		const app = await createApp({
			db,
			auth,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => Date.now(),
			dataKey: Buffer.alloc(32, 1),
			config: {
				origins: [ORIGIN],
				features: [],
				version: "1",
				cookieSecure: "false",
			},
		});
		cleanup.push(async () => {
			await app.close();
		});
		await auth.setupWithToken(issueSetupToken(db, Date.now()), PASSWORD);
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
		await app.ready();
		const list = await app.inject({
			method: "GET",
			url: "/trpc/disk.health.list",
			headers: { cookie },
		});
		expect(list.statusCode).toBe(200);
		expect(list.json().result.data).toMatchObject({
			boxes: [{ box: "local", away: null, noTool: false }],
			drives: [],
		});
	});
});
