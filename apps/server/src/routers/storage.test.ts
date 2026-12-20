import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, createMockHelperHandle } from "@neo/host";
import type { FeatureId } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { StorageService } from "../storage/service.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(features: FeatureId[] = ["settings.storage"]) {
	const db = openDb(":memory:");
	runMigrations(db);
	const clock = { t: T0 };
	const auth = createAuth(db, { now: () => clock.t });
	const helper = createMockHelperHandle({ now: () => clock.t });
	const base = realpathSync(mkdtempSync(join(tmpdir(), "neo-storage-router-")));
	mkdirSync(join(base, "neotest123456"));
	mkdirSync(join(base, "nas", "isos"), { recursive: true });
	const storage = new StorageService({
		db,
		helper,
		clock: () => clock.t,
		mountRoot: base,
		testDigits: () => "123456",
	});
	const app = await createApp({
		db,
		auth,
		host: { ...createHost({ NEO_HOST: "mock" }), helper },
		clock: () => clock.t,
		services: { storage },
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
	return { app, db, helper, storage, cookie, csrf, clock };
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

describe("storage.mounts", () => {
	test("add, list, unmount, mount and remove a share, each audited", async () => {
		const c = await setup();
		const added = await mutate(c, "storage.mounts.add", {
			spec: SPEC,
			purposes: ["iso"],
		});
		expect(added.statusCode, added.body).toBe(200);
		// The version defaults to NFS v3.
		expect(added.json().result.data.spec.version).toBe("3");
		expect(c.helper.mounts()[0]?.spec.version).toBe("3");
		const list = await query(c, "storage.mounts.list");
		expect(list.json().result.data).toMatchObject([
			{
				spec: { name: "nas" },
				purposes: ["iso"],
				status: { state: "mounted" },
			},
		]);
		const off = await mutate(c, "storage.mounts.unmount", { name: "nas" });
		expect(off.json().result.data.status.state).toBe("unmounted");
		const on = await mutate(c, "storage.mounts.mount", { name: "nas" });
		expect(on.json().result.data.status.state).toBe("mounted");
		const removed = await mutate(c, "storage.mounts.remove", { name: "nas" });
		expect(removed.json().result.data).toEqual({ ok: true });
		expect(c.helper.mounts()).toEqual([]);
		const actions = c.db
			.select()
			.from(audit)
			.all()
			.map((r) => `${r.action} ${r.target}`);
		expect(actions).toEqual(
			expect.arrayContaining([
				"storage.mount.add nas",
				"storage.mount.unmount nas",
				"storage.mount.mount nas",
				"storage.mount.remove nas",
			]),
		);
	});

	test("every procedure needs a session", async () => {
		const c = await setup();
		expect(
			(await query(c, "storage.mounts.list", undefined, null)).statusCode,
		).toBe(401);
		expect(
			(await query(c, "storage.mounts.browse", { name: "nas", rel: "" }, null))
				.statusCode,
		).toBe(401);
		for (const [path, body] of [
			["storage.mounts.add", { spec: SPEC, purposes: [] }],
			["storage.mounts.remove", { name: "nas" }],
			["storage.mounts.mount", { name: "nas" }],
			["storage.mounts.unmount", { name: "nas" }],
			["storage.mounts.test", { server: "nas.lan", export: "/x" }],
			["storage.mounts.update", { name: "nas", patch: {} }],
		] as const)
			expect(
				(await mutate(c, path, body, { cookie: null, csrf: null })).statusCode,
				path,
			).toBe(401);
		expect(c.helper.mounts()).toEqual([]);
	});

	test("a mutation without the CSRF token is FORBIDDEN and changes nothing", async () => {
		const c = await setup();
		const r = await mutate(
			c,
			"storage.mounts.add",
			{ spec: SPEC, purposes: [] },
			{ csrf: null },
		);
		expect(r.statusCode).toBe(403);
		expect(c.helper.mounts()).toEqual([]);
		const bad = await mutate(
			c,
			"storage.mounts.add",
			{ spec: SPEC, purposes: [] },
			{ csrf: "wrong" },
		);
		expect(bad.statusCode).toBe(403);
	});

	test("hostile input is refused before any service is asked", async () => {
		const c = await setup();
		for (const spec of [
			{ ...SPEC, server: "a,suid" },
			{ ...SPEC, export: "/a/../b" },
			{ ...SPEC, name: "../x" },
			{ ...SPEC, version: "2" },
			{ ...SPEC, options: "suid" },
		]) {
			const r = await mutate(c, "storage.mounts.add", { spec, purposes: [] });
			expect(r.statusCode, JSON.stringify(spec)).toBe(400);
		}
		expect(c.helper.mounts()).toEqual([]);
		const browse = await query(c, "storage.mounts.browse", {
			name: "nas",
			rel: "../x",
		});
		expect(browse.statusCode).toBe(400);
	});

	test("the feature must be on", async () => {
		const c = await setup(["home"]);
		const r = await mutate(c, "storage.mounts.add", {
			spec: SPEC,
			purposes: [],
		});
		expect(r.json().error.data.neoCode).toBe("UNAVAILABLE");
		expect(c.helper.mounts()).toEqual([]);
		const list = await query(c, "storage.mounts.list");
		expect(list.json().error.data.neoCode).toBe("UNAVAILABLE");
	});

	test("an unmount of a share something uses is CONFLICT with the reasons", async () => {
		const c = await setup();
		await mutate(c, "storage.mounts.add", { spec: SPEC, purposes: [] });
		c.storage.registerUser(async () => ["a backup job runs"]);
		const r = await mutate(c, "storage.mounts.unmount", { name: "nas" });
		expect(r.statusCode).toBe(409);
		expect(r.json().error.message).toContain("a backup job runs");
		const gone = await mutate(c, "storage.mounts.remove", { name: "nas" });
		expect(gone.statusCode).toBe(409);
		expect(c.helper.mounts()[0]?.state).toBe("mounted");
	});

	test("test mounts, reports and leaves nothing behind", async () => {
		const c = await setup();
		const r = await mutate(c, "storage.mounts.test", {
			server: "nas.lan",
			export: "/volume1/neo",
		});
		expect(r.statusCode, r.body).toBe(200);
		expect(r.json().result.data).toMatchObject({
			readable: true,
			writable: true,
		});
		expect(c.helper.mounts()).toEqual([]);
	});

	test("browse lists the folder below the share", async () => {
		const c = await setup();
		await mutate(c, "storage.mounts.add", { spec: SPEC, purposes: [] });
		const r = await query(c, "storage.mounts.browse", { name: "nas", rel: "" });
		expect(r.json().result.data).toEqual([
			{ name: "isos", dir: true, sizeBytes: null },
		]);
	});
});

describe("attention", () => {
	test("a share that does not answer is a Home item", async () => {
		const c = await setup();
		await mutate(c, "storage.mounts.add", { spec: SPEC, purposes: [] });
		c.helper.setMountState("nas", "stalled");
		c.clock.t += 60_000;
		await query(c, "storage.mounts.list");
		const r = await query(c, "attention.list");
		expect(r.json().result.data).toMatchObject([
			{ id: "nas-mount:nas", level: "error", href: "/disk/nas" },
		]);
	});
});
