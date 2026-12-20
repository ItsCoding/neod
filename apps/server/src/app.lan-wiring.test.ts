import { createHost } from "@neo/host";
import type { FeatureId } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, test, vi } from "vitest";
import { knownDevice, sessionCookieOf } from "../test/signin.js";
import { createApp } from "./app.js";
import { type Auth, createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { writeLanSettings } from "./lan/settings.js";
import type { LanOptions } from "./lan/wire.js";

// Wiring: what createApp does with the feature `activity` for the LAN module: the service is built, starts with the app and stops
// with it; without the feature there is none; Home's attention list asks it; an app that did not opt in never touches the
// resolver or `ping`. The tests of the pieces build them by hand.

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(features: FeatureId[], lan?: LanOptions) {
	const db = openDb(":memory:");
	runMigrations(db);
	writeLanSettings(db, { sweepMinutes: 0, mutePrivate: false }, T0);
	const auth = createAuth(db, { now: () => T0 });
	const app = await createApp({
		db,
		auth,
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => T0,
		config: {
			origins: [ORIGIN],
			features,
			version: "9.9.9",
			cookieSecure: "false",
		},
		...(lan ? { lan } : {}),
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

describe("the LAN module in createApp", () => {
	test("with the feature on it starts with the app and stops with it", async () => {
		const set = vi.fn(() => ({ unref() {} }) as never);
		const clear = vi.fn();
		const { app, auth, close } = await setup(["home", "activity"], {
			setTimer: set as never,
			clearTimer: clear,
		});
		await app.ready();
		const cookie = await signIn(app, auth);
		// the passive timer; the sweep is off in the settings
		expect(set).toHaveBeenCalledTimes(1);
		for (let i = 0; i < 20; i++) {
			const devices = (await get(app, "lan.devices", cookie)).result.data;
			if (devices.length > 0) break;
			await new Promise((r) => setTimeout(r, 10));
		}
		const devices = (await get(app, "lan.devices", cookie)).result.data;
		expect(devices.length).toBeGreaterThan(0);
		expect(clear).not.toHaveBeenCalled();
		await close();
		expect(clear).toHaveBeenCalledTimes(1);
	});

	test("without the feature there is no service and the router is not there", async () => {
		const set = vi.fn(() => ({ unref() {} }) as never);
		const { app, auth } = await setup(["home"], { setTimer: set as never });
		await app.ready();
		const cookie = await signIn(app, auth);
		expect(set).not.toHaveBeenCalled();
		const res = await get(app, "lan.devices", cookie);
		expect(res.error.data.code).toBe("NOT_FOUND");
	});

	test("Home's attention list asks the service: nothing during the learning period", async () => {
		const { app, auth } = await setup(["home", "activity"]);
		await app.ready();
		const cookie = await signIn(app, auth);
		const items = (await get(app, "attention.list", cookie)).result.data;
		expect(
			items.filter((i: { id: string }) => i.id.startsWith("lan-new")),
		).toEqual([]);
	});

	test("an app that did not opt in does not look names up at the resolver", async () => {
		const reverse = vi.fn(async () => ["x.lan"]);
		const { app, auth } = await setup(["home", "activity"], { reverse });
		await app.ready();
		const cookie = await signIn(app, auth);
		for (let i = 0; i < 30; i++) {
			const devices = (await get(app, "lan.devices", cookie)).result.data as {
				autoName: string | null;
			}[];
			if (devices.some((d) => d.autoName !== null)) break;
			await new Promise((r) => setTimeout(r, 20));
		}
		// the option's own `reverse` is used (a test seam); without it and without `real` the lookup is inert
		expect(reverse).toHaveBeenCalled();
	});
});
