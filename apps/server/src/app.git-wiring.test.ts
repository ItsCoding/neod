import { createHost } from "@neo/host";
import { afterEach, describe, expect, test } from "vitest";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { SecretStore } from "./secrets/store.js";

// Git sources inside the real app on the mock host.

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

describe("draft deploy keys of the git wizard", () => {
	test("a key older than a day is gone once the server has started, a fresh one is not", async () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const dataKey = Buffer.alloc(32, 1);
		// left by a browser that was closed two days ago, and by one that is open now
		const at = (time: number) => new SecretStore(db, dataKey, () => time);
		at(Date.now() - 2 * 86_400_000).put(
			"draft/left-behind-aaaaaaa/deploy-key",
			"sealed",
		);
		at(Date.now()).put("draft/still-open-bbbbbbbb/deploy-key", "sealed");
		const app = await createApp({
			db,
			auth: createAuth(db, { now: () => Date.now() }),
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => Date.now(),
			dataKey,
			config: {
				origins: ["https://neo.test"],
				features: ["docker", "docker.git"],
				version: "1",
				cookieSecure: "false",
			},
		});
		cleanup.push(async () => {
			await app.close();
			db.$client.close();
		});
		await app.ready();
		expect(
			at(Date.now())
				.list("draft/")
				.map((s) => s.name),
		).toEqual(["draft/still-open-bbbbbbbb/deploy-key"]);
	});
});
