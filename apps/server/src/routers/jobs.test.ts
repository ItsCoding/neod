import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import {
	APP_IDS,
	type AppId,
	JobKind,
	type JobView,
	NeoError,
	PRESET,
	refusalMessage,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { writePolicy } from "../access/policy.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { job as jobTable } from "../db/schema.js";
import { defineJob, type JobImpl, JobService } from "../jobs/service.js";
import { permissiveGuard } from "../machines/guard.js";
import { appRouter } from "./index.js";

let root: string;
let service: JobService;
let active = true;
let csrfOk = true;
let policyDb: ReturnType<typeof openDb>;

const gates: Array<() => void> = [];
function hold() {
	return new Promise<void>((resolve) => gates.push(resolve));
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-jobs-router-"));
	const db = openDb(":memory:");
	policyDb = db;
	runMigrations(db);
	service = new JobService({
		db,
		root,
		clock: Date.now,
		mode: "in-process",
		host: createHost({ NEO_HOST: "mock" }),
	});
	service.register(
		defineJob({
			kind: "iso.download",
			params: z.object({ name: z.string(), wait: z.boolean().optional() }),
			steps: () => ["Fetch"],
			target: (p) => p.name,
			run: async (ctx) => {
				ctx.progress(30, "Fetching");
				if (ctx.params.wait) await hold();
				return { name: ctx.params.name };
			},
		}) as JobImpl<unknown>,
	);
	active = true;
	csrfOk = true;
});
afterEach(() => {
	for (const open of gates.splice(0)) open();
	rmSync(root, { recursive: true, force: true });
});

const signedOut = {
	session: null,
	services: { guard: permissiveGuard },
	deps: { auth: { isActive: () => false } },
	csrf: { valid: () => false },
	csrfHeader: undefined,
} as unknown as Context;

function signedIn(): Context {
	return {
		session: { id: "s1" },
		network: "lan",
		peer: "127.0.0.1",
		services: { guard: permissiveGuard, jobs: service },
		deps: {
			db: policyDb,
			auth: { isActive: () => active },
		},
		csrf: { valid: () => csrfOk },
		csrfHeader: "csrf",
	} as unknown as Context;
}

const code = (error: unknown): string | undefined => {
	if (error instanceof NeoError) return error.code;
	const cause = (error as { cause?: unknown }).cause;
	return cause instanceof NeoError ? cause.code : undefined;
};

const ticks = () => new Promise((done) => setImmediate(done));

describe("jobs router", () => {
	test("list needs a session", async () => {
		await expect(
			appRouter.createCaller(signedOut).jobs.list({}),
		).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await expect(
			appRouter.createCaller(signedOut).jobs.get({ id: "abcdef012345" }),
		).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
	});

	test("list and get return the jobs", async () => {
		const caller = appRouter.createCaller(signedIn());
		const started = await service.start("iso.download", { name: "a.iso" });
		await ticks();
		const list = await caller.jobs.list({});
		expect(list.map((j) => j.id)).toEqual([started.id]);
		expect(await caller.jobs.list({ active: true })).toEqual([]);
		const got = await caller.jobs.get({ id: started.id });
		expect(got).toMatchObject({
			state: "succeeded",
			target: "a.iso",
			result: { name: "a.iso" },
		});
		await expect(caller.jobs.get({ id: "zzzzzzzzzz99" })).rejects.toMatchObject(
			{
				code: "NOT_FOUND",
			},
		);
		await expect(caller.jobs.get({ id: "../etc" })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	});

	test("watch yields the current view, then changes, and ends with the final state", async () => {
		const caller = appRouter.createCaller(signedIn());
		const started = await service.start("iso.download", {
			name: "a.iso",
			wait: true,
		});
		const stream = await caller.jobs.watch({ id: started.id });
		const seen: JobView[] = [];
		const reading = (async () => {
			for await (const view of stream) seen.push(view);
		})();
		await ticks();
		expect(seen.map((v) => [v.state, v.progress])).toEqual([["running", 30]]);
		for (const open of gates.splice(0)) open();
		await reading;
		expect(seen.at(-1)).toMatchObject({ state: "succeeded", progress: 100 });
	});

	test("watch ends with UNAUTHENTICATED after the session is revoked", async () => {
		const caller = appRouter.createCaller(signedIn());
		const started = await service.start("iso.download", {
			name: "a.iso",
			wait: true,
		});
		const stream = await caller.jobs.watch({ id: started.id });
		const iterator = stream[Symbol.asyncIterator]();
		expect((await iterator.next()).value).toMatchObject({ state: "running" });
		active = false;
		// A change arrives; the session is checked before it is yielded.
		void service.cancel(started.id);
		const error = await iterator.next().then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(code(error)).toBe("UNAUTHENTICATED");
	});

	test("watch of an unknown job is NOT_FOUND", async () => {
		const caller = appRouter.createCaller(signedIn());
		const stream = await caller.jobs.watch({ id: "zzzzzzzzzz99" });
		const error = await stream[Symbol.asyncIterator]()
			.next()
			.then(
				() => undefined,
				(e: unknown) => e,
			);
		expect(code(error)).toBe("NOT_FOUND");
	});

	test("cancel needs the CSRF token", async () => {
		const started = await service.start("iso.download", {
			name: "a.iso",
			wait: true,
		});
		csrfOk = false;
		await expect(
			appRouter.createCaller(signedIn()).jobs.cancel({ id: started.id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(service.get(started.id)?.state).toBe("running");
		csrfOk = true;
		expect(
			await appRouter.createCaller(signedIn()).jobs.cancel({ id: started.id }),
		).toEqual({
			ok: true,
		});
		expect(service.get(started.id)?.state).toBe("cancelled");
	});

	test("cancel of a finished job is CONFLICT", async () => {
		const started = await service.start("iso.download", { name: "a.iso" });
		await ticks();
		await expect(
			appRouter.createCaller(signedIn()).jobs.cancel({ id: started.id }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});

/** The apps every kind of job belongs to, as this test expects them: a new kind is added here by hand. */
const KINDS_OF: Array<[readonly AppId[], readonly JobKind[]]> = [
	[
		["machines"],
		[
			"machine.create",
			"iso.upload",
			"iso.download",
			"disk.export",
			"image.from-disk",
			"machine.move",
			"machine.moveback",
			"machine.disk-move",
			"vm.export.remove",
		],
	],
	[
		["machines", "settings"],
		[
			"vm.backup",
			"vm.backup.verify",
			"vm.restore",
			"vm.backup.prune",
			"vm.backup.folder",
			"maintenance.vm.upgrade",
		],
	],
	[
		["docker"],
		[
			"catalog.refresh",
			"catalog.folder",
			"stack.deploy",
			"stack.data-move",
			"stack.data-delete",
			"stack.action",
			"stack.delete",
			"stack.apply",
			"image.pull",
			"image.update",
			"image.build",
			"app.archive",
		],
	],
	[
		["docker", "settings"],
		["volume.backup", "volume.restore", "dump.restore", "docker.images-move"],
	],
	[
		["settings"],
		[
			"folder.backup",
			"folder.restore",
			"files.restore",
			"server.backup",
			"server.restore",
			"neo.backup",
			"neo.restore",
			"backup.maintain",
			"vuln.scan",
			"vuln.db.update",
			"vuln.image.check",
			"changelog.run",
			"autoupdate.run",
			"preboot.refresh",
			"system-move.erase",
			"disk.attach",
			"icloud.sync",
			"icloud.test",
			"icloud.folder",
			"icloud.move",
			"takeout.folder",
			"takeout.survey",
			"takeout.import",
			"takeout.audit",
			"takeout.plan",
			"takeout.apply",
			"takeout.undo",
			"takeout.close",
			"takeout.duplicates",
			"takeout.move",
		],
	],
	[["network"], ["geoip.update"]],
	[["activity"], ["disk.scan"]],
	[["media"], ["media.scan", "media.tv-version", "media.tidy"]],
	[["memory"], ["memory.move"]],
];

describe("acting on a job takes full access to the job's own app", () => {
	/** Every app at view from Tailscale but those named. */
	function fullOnly(...apps: readonly AppId[]) {
		const policy = structuredClone(PRESET);
		for (const app of APP_IDS)
			policy.levels[app].tailscale = apps.includes(app) ? "full" : "view";
		writePolicy(policyDb, policy, "owner", 1);
	}
	/** Every app full from Tailscale but the one named. */
	function fullBut(one: AppId, level: "view" | "hidden") {
		const policy = structuredClone(PRESET);
		for (const app of APP_IDS)
			policy.levels[app].tailscale = app === one ? level : "full";
		writePolicy(policyDb, policy, "owner", 1);
	}
	function running(id: string, kind: JobKind) {
		policyDb
			.insert(jobTable)
			.values({ id, kind, state: "running", createdAt: 1, updatedAt: 1 })
			.run();
	}
	const cancel = (id: string) =>
		appRouter
			.createCaller({ ...signedIn(), network: "tailscale" })
			.jobs.cancel({ id });

	test("every kind of job is on the list", () => {
		expect([...KINDS_OF.flatMap(([, kinds]) => kinds)].sort()).toEqual(
			[...JobKind.options].sort(),
		);
	});

	test.each(
		KINDS_OF.flatMap(([apps, kinds]) =>
			kinds.map((kind) => [kind, apps] as const),
		),
	)("%s", async (kind, apps) => {
		running("actedon00001", kind);
		for (const app of apps)
			for (const level of ["view", "hidden"] as const) {
				fullBut(app, level);
				await expect(cancel("actedon00001")).rejects.toMatchObject({
					code: "FORBIDDEN",
					message: refusalMessage(app, "tailscale", level),
				});
				expect(service.get("actedon00001")?.state).toBe("running");
			}
		// every other app is at view
		fullOnly(...apps);
		expect(await cancel("actedon00001")).toEqual({ ok: true });
		expect(service.get("actedon00001")?.state).toBe("cancelled");
	});

	test("an id with no job goes by Settings", async () => {
		fullBut("settings", "view");
		await expect(cancel("nosuchjob001")).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: refusalMessage("settings", "tailscale", "view"),
		});
		fullOnly("settings");
		await expect(cancel("nosuchjob001")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});
