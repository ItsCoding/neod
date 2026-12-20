import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import { type JobView, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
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
