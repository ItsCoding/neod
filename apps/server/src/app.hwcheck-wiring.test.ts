import { createHost } from "@neo/host";
import type { FeatureId } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../test/signin.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { hwCheck } from "./db/schema.js";

// The hardware check inside the real app on the mock host: it exists with the feature settings, the procedures are mapped, a check
// runs through the mock helper's scripted run, and a check that was running when neod stopped is looked up again at the next start.

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = Date.now();

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(
	features: FeatureId[] = ["settings"],
	db = openDb(":memory:"),
	durationMs = 400,
) {
	runMigrations(db);
	const auth = createAuth(db, { now: () => Date.now() });
	const app = await createApp({
		db,
		auth,
		host: createHost(
			{ NEO_HOST: "mock" },
			{ mockHelper: { hwcheck: { durationMs } } },
		),
		clock: () => Date.now(),
		dataKey: Buffer.alloc(32, 1),
		config: {
			origins: [ORIGIN],
			features,
			version: "1",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		await app.close();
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
	const query = (path: string, input?: unknown) =>
		app.inject({
			method: "GET",
			url: `/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
			headers: { cookie },
		});
	const mutate = async (path: string, input?: unknown, critical = false) => {
		if (critical) {
			const session = auth.validate(cookie, "lan");
			if (!session) throw new Error("no session");
			await auth.confirm(session, PASSWORD, undefined, "10.0.0.5");
		}
		return app.inject({
			method: "POST",
			url: `/trpc/${path}`,
			headers: {
				origin: ORIGIN,
				cookie,
				"x-neo-csrf": csrf,
				"content-type": "application/json",
			},
			payload: JSON.stringify(input ?? {}),
		});
	};
	await app.ready();
	return { app, db, query, mutate };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("hwcheck in the app", () => {
	test("without a session the procedures refuse; without the feature there is no service", async () => {
		const t = await setup();
		const anon = await t.app.inject({
			method: "GET",
			url: `/trpc/hwcheck.history`,
		});
		expect(anon.statusCode).toBe(401);
		const off = await setup(["home"]);
		expect((await off.query("hwcheck.history")).statusCode).toBe(503);
	});

	test("prepare, start (critical), follow and read the result on the mock host", async () => {
		const t = await setup();
		const plan = (
			await t.query("hwcheck.prepare", {
				box: "local",
				parts: ["cpu"],
				disk: "quick",
			})
		).json().result.data;
		expect(plan.refusal).toBeNull();
		expect(plan.installPackages).toEqual(["sysbench"]);
		const input = {
			box: "local",
			parts: ["cpu"],
			disk: "quick",
			installPackages: true,
		};
		// starting needs the confirmation
		const refused = await t.mutate("hwcheck.start", input);
		expect(refused.statusCode).toBe(403);
		const started = await t.mutate("hwcheck.start", input, true);
		expect(started.statusCode).toBe(200);
		const { id } = started.json().result.data as { id: string };
		let state = "running";
		for (let i = 0; i < 60 && state === "running"; i += 1) {
			await wait(250);
			state = (await t.query("hwcheck.get", { id })).json().result.data.state;
		}
		expect(state).toBe("succeeded");
		const run = (await t.query("hwcheck.get", { id })).json().result.data;
		expect(run.result.cpu.singleScore).toBeGreaterThan(0);
		expect(
			(await t.query("hwcheck.history", { box: "local" })).json().result.data,
		).toHaveLength(1);
	}, 30_000);

	test("while a check runs here a machine does not start, with the reason; when it is over it does", async () => {
		const t = await setup(["settings", "machines"], openDb(":memory:"), 1500);
		const power = (opId: string) =>
			t.mutate("machines.power", { name: "haos", action: "start", opId });
		const started = await t.mutate(
			"hwcheck.start",
			{
				box: "local",
				parts: ["cpu"],
				disk: "quick",
				installPackages: true,
			},
			true,
		);
		expect(started.statusCode).toBe(200);
		const { id } = started.json().result.data as { id: string };
		const held = await power("00000000-0000-4000-8000-000000000001");
		expect(held.statusCode).toBe(409);
		expect(held.json().error.message).toMatch(
			/busy: a hardware check is running on this server/,
		);
		// a job of the owner's is refused by the job service with the same reason
		const scan = await t.mutate("disk.scan.start", {});
		expect(scan.statusCode).toBe(409);
		expect(scan.json().error.message).toMatch(/busy: a hardware check/);
		let state = "running";
		for (let i = 0; i < 60 && state === "running"; i += 1) {
			await wait(250);
			state = (await t.query("hwcheck.get", { id })).json().result.data.state;
		}
		expect(state).toBe("succeeded");
		const free = await power("00000000-0000-4000-8000-000000000002");
		expect(free.statusCode).toBe(200);
	}, 30_000);

	test("a check that was running when neod stopped is settled at the next start", async () => {
		const db = openDb(":memory:");
		runMigrations(db);
		db.insert(hwCheck)
			.values({
				id: "00000000000000f1",
				box: "local",
				boxName: "This server",
				state: "running",
				parts: JSON.stringify(["cpu"]),
				disk: "quick",
				actor: null,
				startedAt: Date.now() - 60_000,
			})
			.run();
		const t = await setup(["settings"], db);
		let state = "running";
		for (let i = 0; i < 40 && state === "running"; i += 1) {
			await wait(100);
			state = (await t.query("hwcheck.get", { id: "00000000000000f1" })).json()
				.result.data.state;
		}
		// the mock box has no such run: its unit is gone
		expect(state).toBe("interrupted");
	}, 20_000);
});
