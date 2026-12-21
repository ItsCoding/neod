import { beforeEach, describe, expect, test } from "vitest";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { CheckTooSoon } from "../updates/service.js";
import { appRouter } from "./index.js";

// The feed procedures of Settings > Updates: "Update now", the channel and the switch are the owner's in the panel; an API token and
// the Assistant are refused before the service is even looked at. Checking is a read of GitHub the owner asks for, rate limited.

const db = openDb(":memory:");
runMigrations(db);

const RUN = {
	id: "0123456789abcdef",
	kind: "update",
	fromVersion: "1.0.0",
	toVersion: "1.1.0",
	state: "preparing",
	dbCopy: null,
	fromMigrations: 28,
	toMigrations: 29,
	message: null,
	startedAt: 1_800_000_000_000,
	finishedAt: null,
	source: "feed",
	channel: "release",
	signedBy: null,
	reason: null,
};

const touched: string[] = [];
const service = {
	check: async () => {
		touched.push("check");
		throw new CheckTooSoon(42);
	},
	setChannel: async () => void touched.push("setChannel"),
	setAutoCheck: () => void touched.push("setAutoCheck"),
	update: async () => {
		touched.push("update");
		return {};
	},
	apply: async () => {
		touched.push("apply");
		return RUN;
	},
	rollback: async () => {
		touched.push("rollback");
		return RUN;
	},
};

const ctx = (opts: { apiToken?: object; assistant?: object } = {}) =>
	({
		session: opts.apiToken ? { id: "s1", tokenId: "t" } : { id: "s1" },
		apiToken: opts.apiToken,
		assistant: opts.assistant,
		ip: "127.0.0.1",
		network: "lan",
		peer: "127.0.0.1",
		services: { neoUpdate: service, apiTokens: { isActive: () => true } },
		deps: {
			db,
			clock: () => 1,
			config: { features: ["updates"] },
			auth: { isActive: () => true, anyLive: () => true },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	}) as unknown as Context;

const caller = (c: Context) => appRouter.createCaller(c).neoUpdate;

beforeEach(() => {
	touched.length = 0;
});

describe("the feed procedures", () => {
	test("an API token and the Assistant cannot update, change the channel or the switch", async () => {
		for (const who of [
			{ apiToken: { id: "t" } },
			{ assistant: { runId: "r" } },
		]) {
			const c = caller(ctx(who));
			for (const call of [
				() => c.update({ version: "1.1.0" }),
				() => c.setChannel({ channel: "beta" }),
				() => c.setAutoCheck({ autoCheck: false }),
			])
				await expect(call()).rejects.toBeInstanceOf(Error);
		}
		expect(touched).toEqual([]);
	});

	// The refusal must be the panel-session one (FORBIDDEN), not a failure of the input or of the service, and the service must not be
	// reached: `install` starts a run and `rollback` can put the database back.
	for (const [name, who] of [
		["an API token", { apiToken: { id: "t" } }],
		["an Assistant run", { assistant: { runId: "r" } }],
	] as const)
		test(`${name} cannot install a pending build or roll back`, async () => {
			const c = caller(ctx(who));
			await expect(c.install({ confirm: "1.1.0" })).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(
				c.rollback({ confirm: "1.0.0", restoreDatabase: true }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(touched).toEqual([]);
		});

	test("the owner's panel session can install and roll back", async () => {
		const c = caller(ctx());
		await c.install({ confirm: "1.1.0" });
		await c.rollback({ confirm: "1.0.0", restoreDatabase: false });
		expect(touched).toEqual(["apply", "rollback"]);
	});

	test("a check asked twice within a minute answers 'too many requests' with the wait", async () => {
		const c = caller(ctx());
		await expect(c.check()).rejects.toMatchObject({
			code: "TOO_MANY_REQUESTS",
			message: expect.stringContaining("42"),
		});
		expect(touched).toEqual(["check"]);
	});

	test("the owner's panel session reaches the service", async () => {
		touched.length = 0;
		const c = caller(ctx());
		await c.setChannel({ channel: "beta" });
		await c.setAutoCheck({ autoCheck: false });
		expect(touched).toEqual(["setChannel", "setAutoCheck"]);
		await expect(
			c.setChannel({ channel: "weekly" as never }),
		).rejects.toBeTruthy();
	});
});
