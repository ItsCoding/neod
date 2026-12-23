import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, createMockHelperHandle, createMockVm } from "@neo/host";
import type { FeatureId } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { permissiveGuard } from "../machines/guard.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(
	features: FeatureId[] = ["machines", "machines.backups", "settings.storage"],
) {
	const db = openDb(":memory:");
	runMigrations(db);
	const clock = { t: T0 };
	const auth = createAuth(db, { now: () => clock.t });
	const base = realpathSync(mkdtempSync(join(tmpdir(), "neo-backups-router-")));
	mkdirSync(join(base, "mnt"), { recursive: true });
	const helper = createMockHelperHandle({
		now: () => clock.t,
		mountRoot: join(base, "mnt"),
	});
	const vm = createMockVm({ clock: () => clock.t });
	const app = await createApp({
		db,
		auth,
		host: { ...createHost({ NEO_HOST: "mock" }), helper, vm },
		clock: () => clock.t,
		jobs: { root: join(base, "jobs"), mode: "in-process" },
		storage: { mountRoot: join(base, "mnt"), statusMaxAgeMs: 0 },
		// the room of the NAS folder and of the VM pool is not the disk of the machine the test runs on
		backupFreeBytes: async () => 2 ** 40,
		services: { guard: permissiveGuard },
		config: {
			origins: [ORIGIN],
			features,
			version: "1",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
		rmSync(base, { recursive: true, force: true });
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
	return { app, db, helper, vm, cookie, csrf, clock };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

const mutate = (
	c: Ctx,
	path: string,
	body: unknown,
	over: { csrf?: string | null; cookie?: string | null } = {},
) =>
	c.app.inject({
		method: "POST",
		url: `/trpc/${path}`,
		headers: {
			origin: ORIGIN,
			...(over.cookie === null ? {} : { cookie: over.cookie ?? c.cookie }),
			...(over.csrf === null ? {} : { "x-neo-csrf": over.csrf ?? c.csrf }),
			"content-type": "application/json",
		},
		payload: JSON.stringify(body),
	});
const query = (c: Ctx, path: string, input?: unknown, cookie?: string | null) =>
	c.app.inject({
		method: "GET",
		url: `/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
		headers: cookie === null ? {} : { cookie: cookie ?? c.cookie },
	});

const SPEC = {
	name: "nas",
	server: "192.168.1.20",
	export: "/volume1/neo",
	readOnly: false,
};
const TARGET = { mount: "nas", folder: "neo-backups/vms" };
const addShare = (c: Ctx) =>
	mutate(c, "storage.mounts.add", { spec: SPEC, purposes: ["backups"] });

describe("backups router", () => {
	test("every procedure needs a session, every mutation a CSRF token", async () => {
		const c = await setup();
		for (const path of [
			"backups.list",
			"backups.schedule.get",
			"backups.defaults.get",
		])
			expect(
				(
					await query(
						c,
						path,
						path === "backups.schedule.get" ? { name: "haos" } : {},
						null,
					)
				).statusCode,
				path,
			).toBe(401);
		for (const [path, body] of [
			["backups.machine.run", { name: "haos" }],
			["backups.delete", { id: "abcdefghijkl" }],
			[
				"backups.firmwareChoice",
				{ jobId: "abcdefghijkl", choice: "leave", confirmName: "haos" },
			],
			[
				"backups.restore",
				{
					backupId: "abcdefghijkl",
					mode: "new",
					name: "x",
					startAfter: false,
					opId: crypto.randomUUID(),
				},
			],
			[
				"backups.defaults.set",
				{
					at: "03:30",
					days: [],
					target: null,
					encryptFirmware: false,
					retention: { daily: 7, weekly: 4, monthly: 6 },
				},
			],
		] as const) {
			expect(
				(await mutate(c, path, body, { cookie: null })).statusCode,
				path,
			).toBe(401);
			expect(
				(await mutate(c, path, body, { csrf: null })).statusCode,
				path,
			).toBe(403);
		}
	});

	test("the feature must be on", async () => {
		const c = await setup(["machines", "settings.storage"]);
		const res = await query(c, "backups.list", {});
		expect(res.statusCode).toBe(503);
	});

	test("run, list, verify, restore as new and delete, each audited without file contents", async () => {
		const c = await setup();
		expect((await addShare(c)).statusCode).toBe(200);
		const run = await mutate(c, "backups.machine.run", {
			name: "haos",
			target: TARGET,
		});
		expect(run.statusCode, run.body).toBe(200);
		const { backupId } = run.json().result.data as { backupId: string };
		let row: { state: string } | undefined;
		await vi.waitFor(
			async () => {
				const list = await query(c, "backups.list", {});
				row = (list.json().result.data as { id: string; state: string }[]).find(
					(r) => r.id === backupId,
				);
				expect(row?.state).toBe("succeeded");
			},
			{ timeout: 15_000 },
		);
		const verify = await mutate(c, "backups.verify", { id: backupId });
		expect(verify.statusCode).toBe(200);
		const restore = await mutate(c, "backups.restore", {
			backupId,
			mode: "new",
			name: "haos-copy",
			startAfter: false,
			opId: crypto.randomUUID(),
		});
		expect(restore.statusCode, restore.body).toBe(200);
		expect(restore.json().result.data).toMatchObject({
			name: "haos-copy",
			firmware: "fresh",
		});
		await vi.waitFor(
			async () => expect(await c.vm.get("haos-copy")).not.toBeNull(),
			{ timeout: 15_000 },
		);
		const bad = await mutate(c, "backups.restore", {
			backupId,
			mode: "overwrite",
			confirmName: "nope",
			safetySnapshot: false,
			opId: crypto.randomUUID(),
		});
		expect(bad.statusCode).toBe(400);
		const gone = await mutate(c, "backups.delete", { id: backupId });
		expect(gone.statusCode, gone.body).toBe(200);
		const actions = c.db
			.select()
			.from(audit)
			.all()
			.map((r) => `${r.action} ${r.target}`);
		expect(actions).toEqual(
			expect.arrayContaining([
				"backup.run haos",
				"backup.restore new firmware=fresh haos-copy",
				"backup.delete haos",
			]),
		);
		for (const line of actions)
			expect(line).not.toMatch(/SEALED|nvram|tpm2-00/i);
	});

	test("the choice on a restore's Home item is audited before it runs and again when it fails; an unknown choice is refused", async () => {
		const c = await setup();
		const input = {
			jobId: "abcdefghijkl",
			choice: "back",
			confirmName: "haos",
		};
		const gone = await mutate(c, "backups.firmwareChoice", input);
		expect(gone.statusCode).toBe(404);
		expect(gone.json().error.message).toMatch(/nothing left to decide/);
		const actions = c.db
			.select()
			.from(audit)
			.all()
			.map((r) => `${r.action} ${r.target}`);
		expect(actions).toEqual(
			expect.arrayContaining([
				"backup.restore.firmware back job=abcdefghijkl haos",
				"backup.restore.firmware back job=abcdefghijkl failed haos",
			]),
		);
		const odd = await mutate(c, "backups.firmwareChoice", {
			...input,
			choice: "delete",
		});
		expect(odd.statusCode).toBe(400);
	});

	test("schedule and defaults round-trip; a share not meant for backups is refused", async () => {
		const c = await setup();
		await mutate(c, "storage.mounts.add", { spec: SPEC, purposes: ["iso"] });
		const schedule = {
			enabled: true,
			at: "04:15",
			days: ["mon"],
			target: TARGET,
			encryptFirmware: false,
			excludeDisks: [],
		};
		const retention = { daily: 3, weekly: 2, monthly: 1 };
		const refused = await mutate(c, "backups.schedule.set", {
			name: "haos",
			schedule,
			retention,
		});
		expect(refused.statusCode).toBe(400);
		await mutate(c, "storage.mounts.update", {
			name: "nas",
			patch: { purposes: ["backups"] },
		});
		const saved = await mutate(c, "backups.schedule.set", {
			name: "haos",
			schedule,
			retention,
		});
		expect(saved.statusCode, saved.body).toBe(200);
		const got = (
			await query(c, "backups.schedule.get", { name: "haos" })
		).json().result.data;
		expect(got).toMatchObject({
			custom: true,
			targetChosen: true,
			schedule: { at: "04:15", days: ["mon"] },
			retention,
		});
		expect(got.nextRunAt).toBeGreaterThan(c.clock.t);
		const defaults = {
			at: "02:00",
			days: [],
			target: TARGET,
			encryptFirmware: true,
			retention,
		};
		expect((await mutate(c, "backups.defaults.set", defaults)).statusCode).toBe(
			200,
		);
		expect((await query(c, "backups.defaults.get")).json().result.data).toEqual(
			defaults,
		);
		// A machine that has no schedule of its own shows the defaults.
		const other = (
			await query(c, "backups.schedule.get", { name: "dev-debian-01" })
		).json().result.data;
		expect(other).toMatchObject({
			custom: false,
			schedule: { enabled: false, at: "02:00" },
		});
		const bad = await mutate(c, "backups.defaults.set", {
			...defaults,
			at: "25:00",
		});
		expect(bad.statusCode).toBe(400);
	});
});

describe("backups.destination", () => {
	test("says where VM backups go, needs a session, and the notice is acknowledged by a mutation with a CSRF token", async () => {
		const c = await setup();
		expect(
			(await query(c, "backups.destination", undefined, null)).statusCode,
		).toBe(401);
		// a host without Docker backups: the plain folder, no state lock, nothing to be told
		expect((await query(c, "backups.destination")).json().result.data).toEqual({
			kind: "folder",
			locked: false,
			moved: null,
		});
		expect(
			(await mutate(c, "backups.destinationSeen", undefined, { csrf: null }))
				.statusCode,
		).toBe(403);
		expect(
			(await mutate(c, "backups.destinationSeen", undefined)).statusCode,
		).toBe(200);
	});
});
