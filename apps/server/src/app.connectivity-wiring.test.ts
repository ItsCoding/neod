import { createHost } from "@neo/host";
import type { FeatureId } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../test/signin.js";
import { createApp } from "./app.js";
import { type Auth, createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { fail, ok } from "./connectivity/probes.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";

// Wiring: what createApp does with the feature `activity`: the monitor starts with the app, its seeded targets and its
// attention items are served, and with the feature off nothing exists. The tests of the pieces build them by hand.

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(features: FeatureId[], internetDown = false) {
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0 });
	let now = T0;
	const app = await createApp({
		db,
		auth,
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => now,
		config: {
			origins: [ORIGIN],
			features,
			version: "9.9.9",
			cookieSecure: "false",
		},
		connectivity: {
			tickMs: 10,
			probe: async (spec) =>
				internetDown &&
				spec.host &&
				/^(1\.1\.1\.1|8\.8\.8\.8|9\.9\.9\.9)$/.test(spec.host)
					? fail("timeout", "No answer to a ping", "icmp")
					: ok(3),
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	return {
		app,
		auth,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

const call = async (app: FastifyInstance, path: string, cookie: string) =>
	(
		await app.inject({
			method: "GET",
			url: `/trpc/${path}`,
			headers: { cookie },
		})
	).json();

async function signIn(app: FastifyInstance, auth: Auth) {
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

const waitFor = async (check: () => Promise<boolean>) => {
	for (let i = 0; i < 100; i += 1) {
		if (await check()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error("condition not reached");
};

describe("the connectivity monitor in createApp", () => {
	test("with the feature on it starts with the app, seeds its targets and probes them", async () => {
		const { app, auth, advance } = await setup(["home", "activity"]);
		const cookie = await signIn(app, auth);
		const list = await call(app, "connectivity.targets.list", cookie);
		expect(list.result.data).toHaveLength(9);
		advance(5000);
		await waitFor(
			async () =>
				(await call(app, "connectivity.status", cookie)).result.data.internet
					.state === "up",
		);
	});

	test("an internet outage reaches Home's attention list", async () => {
		const { app, auth, advance } = await setup(["home", "activity"], true);
		const cookie = await signIn(app, auth);
		await waitFor(async () => {
			advance(31_000);
			const items =
				(await call(app, "attention.list", cookie)).result?.data ?? [];
			return items.some(
				(i: { id: string }) => i.id === "connectivity-internet-down",
			);
		});
	});

	test("with the feature off there is no monitor and the router is not there", async () => {
		const { app, auth } = await setup(["home"]);
		const cookie = await signIn(app, auth);
		const res = await call(app, "connectivity.status", cookie);
		expect(res.error.data.neoCode).toBe("NOT_FOUND");
	});
});
