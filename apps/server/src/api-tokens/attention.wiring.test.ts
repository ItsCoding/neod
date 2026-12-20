import { createHost } from "@neo/host";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createTokenService } from "./service.js";

// Wiring: createApp serves the token notices on Home (the pieces are tested in attention.test.ts).

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const DAY = 86_400_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

describe("API token notices in createApp", () => {
	test("an expiring token and an expired token reach Home's attention list, and a revoke clears the item", async () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const auth = createAuth(db, { now: () => T0 });
		let now = T0;
		const apiTokens = createTokenService(db, () => now);
		const app = await createApp({
			db,
			auth,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => now,
			config: {
				origins: [ORIGIN],
				features: ["home"],
				version: "9.9.9",
				cookieSecure: "false",
			},
			services: { apiTokens },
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
		const cookie = sessionCookieOf(login.headers["set-cookie"]);
		const titles = async () =>
			(
				(
					await app.inject({
						method: "GET",
						url: "/trpc/attention.list",
						headers: { cookie: cookie as string },
					})
				).json().result.data as { id: string; title: string }[]
			)
				.filter((i) => i.id.startsWith("api-token-"))
				.map((i) => i.title);

		const { id } = apiTokens.create({
			name: "laptop",
			ceiling: "control",
			allowShell: false,
			lifetime: "30d",
		});
		expect(await titles()).toEqual([]);
		now = T0 + 24 * DAY;
		expect(await titles()).toEqual([
			`API token laptop expires on ${new Date(T0 + 30 * DAY).toLocaleDateString("sv-SE")}`,
		]);
		now = T0 + 31 * DAY;
		expect(await titles()).toEqual(["API token laptop has expired"]);
		apiTokens.revoke(id);
		expect(await titles()).toEqual([]);
	});
});
