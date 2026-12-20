import { spawn } from "node:child_process";
import { createHost } from "@neo/host";
import type { FeatureId } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, test, vi } from "vitest";
import { knownDevice, sessionCookieOf } from "../test/signin.js";
import { createApp } from "./app.js";
import { type Auth, createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { ok } from "./connectivity/probes.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import type { SpeedtestOptions } from "./speedtest/wire.js";

// Wiring: what createApp does with the feature `activity` for the speed test: the service is built, starts with the app and stops
// with it; without the feature there is none; the mock host measures nothing. The tests of the pieces build them by hand.

// ping is the only process the speed test spawns: every spawn of this file is recorded and passed through
vi.mock("node:child_process", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:child_process")>();
	return { ...original, spawn: vi.fn(original.spawn) };
});

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

async function setup(features: FeatureId[], speedtest?: SpeedtestOptions) {
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0 });
	const now = T0;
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
		connectivity: { tickMs: 10, probe: async () => ok(3) },
		...(speedtest ? { speedtest } : {}),
	});
	let closed = false;
	cleanup.push(async () => {
		if (!closed) await app.close();
		db.$client.close();
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	return {
		app,
		auth,
		db,
		close: async () => {
			closed = true;
			await app.close();
		},
	};
}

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

const get = async (app: FastifyInstance, path: string, cookie: string) =>
	(
		await app.inject({
			method: "GET",
			url: `/trpc/${path}`,
			headers: { cookie },
		})
	).json();

describe("the speed test in createApp", () => {
	test("with the feature on it starts with the app and stops with it", async () => {
		const set = vi.fn(() => ({ unref() {} }) as never);
		const clear = vi.fn();
		const { app, auth, close } = await setup(["home", "activity"], {
			setTimer: set as never,
			clearTimer: clear,
		});
		await app.ready();
		const cookie = await signIn(app, auth);
		expect(set).toHaveBeenCalledTimes(1);
		expect(clear).not.toHaveBeenCalled();
		const settings = await get(app, "speedtest.settings.get", cookie);
		expect(settings.result.data).toEqual({ intervalMinutes: 360 });
		const state = await get(app, "speedtest.state", cookie);
		expect(state.result.data).toMatchObject({ running: null, lastRunAt: null });
		await close();
		expect(clear).toHaveBeenCalledTimes(1);
	});

	test("without the feature there is no service and the router is not there", async () => {
		const set = vi.fn(() => ({ unref() {} }) as never);
		const { app, auth } = await setup(["home"], { setTimer: set as never });
		await app.ready();
		const cookie = await signIn(app, auth);
		expect(set).not.toHaveBeenCalled();
		const res = await get(app, "speedtest.state", cookie);
		expect(res.error.data.code).toBe("NOT_FOUND");
	});

	test("an app built without the speedtest option never reaches the real engine: no fetch, no ping, whatever the timers do", async () => {
		const boom = vi.fn(() => {
			throw new Error("nothing may leave the machine");
		});
		vi.stubGlobal("fetch", boom);
		vi.mocked(spawn).mockClear();
		// only the service's timer is faked: the app itself starts on real ones
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const { app, auth } = await setup(["home", "activity"]);
		await app.ready();
		const cookie = await signIn(app, auth);
		await vi.advanceTimersByTimeAsync(120_000);
		await new Promise((r) => setTimeout(r, 100));
		// a run was due and went through the inert engine: it is on the books, as failed, and nothing was fetched or spawned
		const state = (await get(app, "speedtest.state", cookie)).result.data;
		expect(state).toMatchObject({ running: null, lastRunAt: T0 });
		expect(boom).not.toHaveBeenCalled();
		expect(
			vi.mocked(spawn).mock.calls.filter((c) => c[1]?.includes("1.1.1.1")),
		).toEqual([]);
	});

	test("the mock option runs the fake engine: a manual run is going after 200 ms and nothing is fetched", async () => {
		const boom = vi.fn(() => {
			throw new Error("the mock host sends nothing");
		});
		vi.stubGlobal("fetch", boom);
		const { app, auth } = await setup(["home", "activity"], { mock: true });
		await app.ready();
		const cookie = await signIn(app, auth);
		const me = await get(app, "auth.me", cookie);
		const run = await app.inject({
			method: "POST",
			url: "/trpc/speedtest.run",
			headers: {
				cookie,
				origin: ORIGIN,
				"x-neo-csrf": me.result.data.csrfToken,
				"content-type": "application/json",
			},
			payload: "{}",
		});
		expect(run.statusCode).toBe(200);
		const { runId } = run.json().result.data;
		await new Promise((r) => setTimeout(r, 200));
		// the real engine would have called the (failing) fetch and ended at once; the fake one is still measuring
		const state = (await get(app, "speedtest.state", cookie)).result.data;
		expect(state.running).toMatchObject({ runId, phase: "latency" });
		expect(boom).not.toHaveBeenCalled();
	});
});
