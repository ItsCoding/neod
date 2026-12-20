import { createHost } from "@neo/host";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { UnlockLog } from "./log.js";

// Wiring: createApp serves Home's item about failed unlock tries, imports the attempts file when it is ready, and hides
// everything on a host without the state lock (the pieces are tested in log.test.ts).

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = Date.parse("2026-11-26T12:00:00.000Z");

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(configured: boolean) {
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0 });
	const file = [
		// the order of a real boot: a wrong try on the lock page, then the unlock (after it nothing can be wrong any more)
		{
			at: new Date(T0 - 3000).toISOString(),
			source: "10.0.0.9",
			result: "wrong",
		},
		{
			at: new Date(T0 - 2000).toISOString(),
			source: "console",
			result: "opened",
		},
	]
		.map((l) => JSON.stringify(l))
		.join("\n");
	const statelock = new UnlockLog({
		db,
		configured,
		now: () => T0,
		readAttempts: async () => file,
	});
	const app = await createApp({
		db,
		auth,
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => T0,
		config: {
			origins: [ORIGIN],
			features: ["home"],
			version: "9.9.9",
			cookieSecure: "false",
		},
		services: { statelock },
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	await app.ready();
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
	const items = async () =>
		(
			(
				await app.inject({
					method: "GET",
					url: "/trpc/attention.list",
					headers: { cookie },
				})
			).json().result.data as { id: string; title: string }[]
		).filter((i) => i.id === "unlock-failed-tries");
	return { items, statelock };
}

describe("the unlock log in createApp", () => {
	test("configured: the attempts file is imported at start and Home shows the failed try; dismissing clears it", async () => {
		const { items, statelock } = await setup(true);
		expect(statelock.status().failedSinceLast).toBe(1);
		expect((await items()).map((i) => i.title)).toEqual([
			"1 failed unlock try before the last unlock",
		]);
		statelock.dismissFailures();
		expect(await items()).toEqual([]);
	});

	test("not configured: nothing is imported and Home has no item", async () => {
		const { items, statelock } = await setup(false);
		expect(await items()).toEqual([]);
		expect(statelock.attempts({ limit: 10 })).toEqual([]);
	});
});
