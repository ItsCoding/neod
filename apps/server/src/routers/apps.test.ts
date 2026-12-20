import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type AppOffload, createAppOffload } from "../apps/offload.js";
import { createAppService } from "../apps/service.js";
import {
	type AppsSettingsService,
	createAppsSettings,
} from "../apps/settings.js";
import { writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import {
	type ImageHarness,
	imageHarness,
} from "../docker/image-projects/test-support.js";
import { appArchiveJob } from "../jobs/kinds/app-archive.js";
import type { JobImpl } from "../jobs/service.js";
import { ProxyIpam } from "../stacks/ipam.js";
import { appRouter } from "./index.js";

let h: ImageHarness;
let apps: ReturnType<typeof createAppService>;
let settings: AppsSettingsService;
let offload: AppOffload;
let base: string;
let share: string;
beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-apps-router-")));
	share = join(base, "mnt", "nas");
	mkdirSync(share, { recursive: true });
	h = imageHarness({ kinds: [appArchiveJob as JobImpl<unknown>] });
	apps = createAppService({
		images: h.images,
		files: h.files,
		stacks: h.service,
		publishing: { addInternal: async () => ({}) as never },
		jobs: h.jobs,
		docker: h.host.docker,
		ipam: new ProxyIpam(h.db, "172.30.0.0/16"),
		clock: () => h.now.value,
		appsRoot: () => null,
		owner: { uid: 1000, gid: 1000 },
		addressOf: (label) => `https://${label}.lab.test`,
		pollMs: 5,
		healthWaitMs: 1000,
		audit: (entry) => writeAudit(h.db, h.now.value, entry),
	});
	settings = createAppsSettings({
		db: h.db,
		clock: () => h.now.value,
		stacksRoot: h.dirs.projects,
		mountRoot: join(base, "mnt"),
		shares: async () => ["nas", "backup"],
		isStackFolder: () => false,
		probe: async () => {},
	});
	offload = createAppOffload({
		apps,
		images: h.images,
		stacks: h.service,
		jobs: h.jobs,
		activity: apps.activity,
		settings: () => settings.get().offload,
		shareDir: async () => share,
		clock: () => h.now.value,
		audit: (entry) => writeAudit(h.db, h.now.value, entry),
	});
	apps.attachLoadBack((name) => offload.loadBack(name));
});
afterEach(async () => {
	await h.close();
	rmSync(base, { recursive: true, force: true });
});

const signedOut = {
	session: null,
	services: {},
	deps: { auth: { isActive: () => false } },
	csrf: { valid: () => false },
	csrfHeader: undefined,
} as unknown as Context;

function signedIn(withApps = true): Context {
	return {
		session: { id: "s1", ownerId: "owner" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: withApps
			? {
					stacks: h.service,
					jobs: h.jobs,
					imageProjects: h.images,
					apps,
					appsSettings: settings,
					appsOffload: offload,
				}
			: {},
		deps: {
			db: h.db,
			clock: () => h.now.value,
			auth: { isActive: () => true },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	} as unknown as Context;
}

const caller = (ctx: Context = signedIn()) => appRouter.createCaller(ctx);

describe("apps router", () => {
	test("every procedure needs a session", async () => {
		const c = caller(signedOut);
		await expect(
			c.apps.create({ name: "hello", template: "api" }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		await expect(c.apps.release({ name: "hello" })).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await expect(c.apps.undo({ name: "hello" })).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await expect(c.apps.touch({ name: "hello" })).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await expect(c.apps.ensureLocal({ name: "hello" })).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
	});

	test("without Docker the procedures answer UNAVAILABLE", async () => {
		await expect(
			caller(signedIn(false)).apps.undo({ name: "hello" }),
		).rejects.toThrow(/Docker is not enabled/);
	});

	test("create, undo (list), release round trip, with the audit rows of the owner", async () => {
		const c = caller();
		const made = await c.apps.create({ name: "hello", template: "static" });
		expect(made.preview).toBe("https://hello-dev.lab.test");
		expect(await c.apps.undo({ name: "hello" })).toEqual({
			snapshots: [{ id: 1, label: "created from static" }],
		});
		expect(await c.apps.release({ name: "hello", message: "first" })).toEqual({
			address: "https://hello.lab.test",
			build: 1,
		});
		const rows = h.db.$client
			.prepare("select actor, action, target from audit order by rowid")
			.all();
		expect(rows).toEqual([
			{ actor: "owner", action: "app.create", target: "hello" },
			{ actor: "owner", action: "app.release", target: "hello" },
		]);
	});

	test("a name that is not an app is refused, a bad name is a bad request", async () => {
		const c = caller();
		await h.images.create("plain");
		await expect(c.apps.release({ name: "plain" })).rejects.toThrow(
			"plain is not an app.",
		);
		await expect(
			c.apps.create({ name: "Bad Name", template: "api" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			c.apps.create({ name: "hello", template: "rails" as never }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	test("ensureLocal and touch leave an image project that is not an app alone", async () => {
		const c = caller();
		await h.images.create("plain");
		expect(await c.apps.ensureLocal({ name: "plain" })).toEqual({ note: null });
		expect(await c.apps.touch({ name: "plain" })).toEqual({ app: false });
		expect(h.images.store.byName("plain")?.lastActivityAt).toBeNull();
		await c.apps.create({ name: "hello", template: "api" });
		h.now.value += 1000;
		expect(await c.apps.touch({ name: "hello" })).toEqual({ app: true });
		expect(h.images.store.byName("hello")?.lastActivityAt).toBe(h.now.value);
		expect(await c.apps.ensureLocal({ name: "hello" })).toEqual({ note: null });
		expect(await c.imageProjects.exists({ name: "hello" })).toEqual({
			exists: true,
			folder: null,
			app: true,
		});
	});

	test("list, settings, offloadNow and loadBack need a session", async () => {
		const c = caller(signedOut);
		for (const call of [
			() => c.apps.list(),
			() => c.apps.settings.get(),
			() => c.apps.settings.set({}),
			() => c.apps.offloadNow({ name: "hello" }),
			() => c.apps.loadBack({ name: "hello" }),
		])
			await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("settings: defaults, a share and days are saved and audited, a bad share is refused and nothing is saved", async () => {
		const c = caller();
		expect(await c.apps.settings.get()).toEqual({
			root: null,
			offload: { share: null, days: 7 },
		});
		expect(
			await c.apps.settings.set({ offload: { share: "nas", days: 3 } }),
		).toEqual({ root: null, offload: { share: "nas", days: 3 } });
		await expect(
			c.apps.settings.set({ offload: { share: "nope", days: 5 } }),
		).rejects.toThrow(/nope is not a NAS share/);
		expect((await c.apps.settings.get()).offload).toEqual({
			share: "nas",
			days: 3,
		});
		expect(
			h.db.$client
				.prepare("select actor, action from audit order by rowid")
				.all(),
		).toEqual([{ actor: "owner", action: "apps.settings.set" }]);
	});

	test("list says where each app is; offloadNow and loadBack move it and the audit rows name the owner", async () => {
		const c = caller();
		await c.apps.settings.set({ offload: { share: "nas", days: 7 } });
		await c.apps.create({ name: "hello", template: "api" });
		const [before] = await c.apps.list();
		expect(before).toMatchObject({
			name: "hello",
			template: "api",
			state: "local",
			share: null,
			preview: "https://hello-dev.lab.test",
			address: null,
		});
		expect(await c.apps.offloadNow({ name: "hello" })).toEqual({
			share: "nas",
		});
		const [after] = await c.apps.list();
		expect(after).toMatchObject({
			state: "offloaded",
			share: "nas",
			preview: null,
		});
		expect(await c.apps.loadBack({ name: "hello" })).toEqual({
			note: "The app was loaded back from nas.",
		});
		expect((await c.apps.list())[0]).toMatchObject({
			state: "local",
			share: null,
			preview: "https://hello-dev.lab.test",
		});
		const actions = h.db.$client
			.prepare("select actor, action from audit order by rowid")
			.all();
		expect(actions).toEqual([
			{ actor: "owner", action: "apps.settings.set" },
			{ actor: "owner", action: "app.create" },
			{ actor: "owner", action: "app.offload" },
			{ actor: "neo", action: "app.loadback" },
		]);
	});

	test("offloadNow and loadBack refuse a name that is not an app", async () => {
		const c = caller();
		await c.apps.settings.set({ offload: { share: "nas", days: 7 } });
		await h.images.create("plain");
		await expect(c.apps.offloadNow({ name: "plain" })).rejects.toThrow(
			"plain is not an app.",
		);
		await expect(c.apps.loadBack({ name: "plain" })).rejects.toThrow(
			"plain is not an app.",
		);
	});
});
