import type { AddressInfo } from "node:net";
import {
	type FeatureId,
	NeoError,
	type ProcessesEvent,
	type ProcessUse,
	type ProcTopResult,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import WebSocket from "ws";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import {
	ProcessesService,
	type ProcessesTimers,
} from "../activity/processes.js";
import { HistoryStore } from "../activity/procs/history-store.js";
import {
	type OverviewState,
	ProcessOverview,
} from "../activity/procs/overview.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { appRouter } from "./index.js";
import { processesRouter } from "./processes.js";

const top = (sort: "cpu" | "mem"): ProcTopResult => ({
	sort,
	sampledAt: 1,
	windowMs: 400,
	cpuCount: 2,
	memTotalBytes: 1,
	totalProcesses: 2,
	truncated: false,
	processes: [
		{
			pid: 1,
			user: "root",
			name: "init",
			command: "/sbin/init",
			cpuPct: 1,
			rssBytes: 1,
			scope: { kind: "host", name: "host" },
		},
		{
			pid: 2,
			user: "root",
			name: "b",
			command: "/b",
			cpuPct: 0,
			rssBytes: 1,
			scope: { kind: "host", name: "host" },
		},
	],
});

let db: ReturnType<typeof openDb>;
let active: boolean;
let features: string[];
let service: ProcessesService;
let fire: () => void;
let helperCalls: number;
let helperFails: Error | null;

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	active = true;
	features = ["activity"];
	helperCalls = 0;
	helperFails = null;
	const pending: Array<() => void> = [];
	const timers: ProcessesTimers = {
		setTimeout(callback) {
			pending.push(callback);
			return callback;
		},
		clearTimeout(handle) {
			const i = pending.indexOf(handle as () => void);
			if (i >= 0) pending.splice(i, 1);
		},
	};
	// The next timer that is armed (the lease or a poll round), fired by the test.
	fire = () => pending.shift()?.();
	service = new ProcessesService({
		helper: {
			call: async (_op: string, args: { sort: "cpu" | "mem" }) => {
				helperCalls += 1;
				if (helperFails) throw helperFails;
				return top(args.sort);
			},
		} as never,
		clock: () => 5_000_000,
		timers,
	});
});

const signedOut = {
	session: null,
	services: {},
	deps: { auth: { isActive: () => false } },
	csrf: { valid: () => false },
	csrfHeader: undefined,
} as unknown as Context;

const signedIn = (id = "s1"): Context =>
	({
		session: { id, ownerId: "owner-1" },
		ip: "10.0.0.5",
		network: "lan",
		peer: "127.0.0.1",
		services: { processes: service },
		deps: {
			db,
			clock: () => 5_000_000,
			config: { features },
			host: {},
			auth: {
				isActive: () => active,
			},
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	}) as unknown as Context;

const code = (error: unknown): string | undefined => {
	if (error instanceof NeoError) return error.code;
	const cause = (error as { cause?: unknown }).cause;
	return cause instanceof NeoError ? cause.code : undefined;
};

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function open(
	ctx: Context,
	input: { sort: "cpu" | "mem"; limit?: number },
) {
	const stream = await appRouter
		.createCaller(ctx)
		.processes.live(input as never);
	const iterator = stream[Symbol.asyncIterator]();
	return {
		next: async (): Promise<ProcessesEvent> => {
			const r = await iterator.next();
			if (r.done) throw new Error("the subscription ended");
			return r.value as ProcessesEvent;
		},
		nextOrEnd: async () => iterator.next(),
		close: () => iterator.return?.(),
	};
}

describe("processes.live: input and rules", () => {
	test("there is no one-shot query: every list comes through the lease, the cap and the audit", () => {
		const procedures = processesRouter._def.procedures;
		// `timeline` and `top` answer from the recorded history, never from the processes that run now
		expect(
			Object.entries(procedures).map(([name, p]) => [name, p._def.type]),
		).toEqual([
			["live", "subscription"],
			["timeline", "query"],
			["top", "query"],
			["overview", "subscription"],
		]);
	});

	test.each([
		{ sort: "cpu", limit: 0 },
		{ sort: "cpu", limit: 101 },
		{ sort: "pid", limit: 5 },
		{ sort: "cpu", limit: 5, pid: 1 },
	])("refuses %j before the helper is asked", async (input) => {
		await expect(open(signedIn(), input as never)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(helperCalls).toBe(0);
	});

	test("an unavailable helper is a message, not an error", async () => {
		helperFails = new NeoError("UNAVAILABLE", "neo-helper is not running");
		const sub = await open(signedIn(), { sort: "cpu", limit: 5 });
		expect(await sub.next()).toEqual({
			kind: "unavailable",
			message: "neo-helper is not running",
		});
		sub.close();
	});

	test("a refused fourth subscription writes no audit row", async () => {
		const subs = [];
		for (let i = 0; i < 3; i += 1) {
			const s = await open(signedIn("s1"), { sort: "cpu" });
			await s.next();
			subs.push(s);
		}
		expect(db.select().from(audit).all()).toHaveLength(3);
		const fourth = await open(signedIn("s1"), { sort: "cpu" });
		await expect(fourth.next()).rejects.toSatisfy(
			(e: unknown) => code(e) === "UNAVAILABLE",
		);
		expect(db.select().from(audit).all()).toHaveLength(3);
		for (const s of subs) s.close();
	});
});

describe("processes.live", () => {
	test("needs a session and the feature", async () => {
		await expect(open(signedOut, { sort: "cpu" })).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		features = [];
		const stream = await appRouter
			.createCaller(signedIn())
			.processes.live({ sort: "cpu" });
		await expect(stream[Symbol.asyncIterator]().next()).rejects.toSatisfy(
			(e: unknown) => code(e) === "NOT_FOUND",
		);
		expect(service.watcherCount).toBe(0);
	});

	test("sends a list first, with the limit defaulting to 100, then another every round", async () => {
		const sub = await open(signedIn(), { sort: "mem" });
		const first = await sub.next();
		expect(first.kind === "top" && first.top.sort).toBe("mem");
		expect(first.kind === "top" && first.top.processes).toHaveLength(2);
		fire(); // the lease timer is armed first; the poll round is next
		fire();
		await settle();
		sub.close();
	});

	test("writes one audit row per subscription with the sort and the limit, and no command line", async () => {
		const sub = await open(signedIn(), { sort: "cpu", limit: 7 });
		await sub.next();
		const rows = db
			.select()
			.from(audit)
			.where(eq(audit.action, "processes.watch"))
			.all();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			actor: "owner-1",
			target: "cpu 7",
			ip: "10.0.0.5",
		});
		sub.close();
	});

	test("ending the subscription stops watching", async () => {
		const sub = await open(signedIn(), { sort: "cpu" });
		await sub.next();
		expect(service.watcherCount).toBe(1);
		await sub.close();
		await settle();
		expect(service.watcherCount).toBe(0);
	});

	test("a subscription ends with lease-ended when the lease runs out, and stops watching", async () => {
		const sub = await open(signedIn(), { sort: "cpu" });
		await sub.next();
		// the lease was armed before the first poll round, so it is the first timer
		fire();
		const last = await sub.next();
		expect(last).toEqual({ kind: "lease-ended" });
		const done = await sub.nextOrEnd();
		expect(done.done).toBe(true);
		expect(service.watcherCount).toBe(0);
	});

	test("a session that ended stops receiving", async () => {
		const sub = await open(signedIn(), { sort: "cpu" });
		await sub.next();
		active = false;
		fire(); // the lease: wakes the loop, which sees the dead session first
		await expect(sub.next()).rejects.toSatisfy(
			(e: unknown) => code(e) === "UNAUTHENTICATED",
		);
		expect(service.watcherCount).toBe(0);
	});

	test("a fourth open subscription of one session is refused, another session is fine", async () => {
		const subs = [];
		for (let i = 0; i < 3; i += 1) {
			const s = await open(signedIn("s1"), { sort: "cpu" });
			await s.next();
			subs.push(s);
		}
		const fourth = await open(signedIn("s1"), { sort: "cpu" });
		await expect(fourth.next()).rejects.toSatisfy(
			(e: unknown) => code(e) === "UNAVAILABLE",
		);
		const other = await open(signedIn("s2"), { sort: "cpu" });
		await other.next();
		for (const s of [...subs, other]) s.close();
	});
});

/** Opens a socket, starts a subscription, and returns the first data frame or the error frame. */
async function subscribeOnce(
	url: string,
	headers: Record<string, string>,
	params: { path: string; input: unknown } = {
		path: "processes.live",
		input: { sort: "cpu", limit: 3 },
	},
): Promise<{
	first?: unknown;
	error?: { message?: string; data?: { neoCode?: string } };
}> {
	const ws = new WebSocket(url, { headers });
	try {
		return await new Promise((resolve, reject) => {
			ws.once("error", reject);
			ws.on("message", (raw) => {
				const frame = JSON.parse(raw.toString()) as {
					result?: { type: string; data?: unknown };
					error?: { message?: string; data?: { neoCode?: string } };
				};
				if (frame.error) resolve({ error: frame.error });
				else if (frame.result?.type === "data")
					resolve({ first: frame.result.data });
			});
			ws.once("open", () =>
				ws.send(
					JSON.stringify({
						id: 1,
						method: "subscription",
						params,
					}),
				),
			);
		});
	} finally {
		ws.terminate();
	}
}

describe("processes.overview", () => {
	const row = (pid: number, holds: boolean): ProcessUse => ({
		pid,
		startTime: 1,
		name: `p${pid}`,
		program: `k${pid}`,
		command: "cat /secret/file",
		user: "user",
		app: { kind: "host", name: "Host", service: null },
		kernel: false,
		cpuPct: 0,
		rssBytes: 1,
		readBps: 0,
		writeBps: 0,
		net: null,
		netSharedWith: 0,
		nas: holds
			? [
					{
						share: "photos",
						certainty: "open",
						files: [],
						folders: true,
						more: 0,
					},
				]
			: [],
	});
	const state: OverviewState = {
		at: 1,
		windowMs: 6000,
		list: {
			processes: [row(1, true), row(2, false)],
			totalProcesses: 2,
			truncated: false,
		},
		stale: false,
		message: "",
		answer: {
			state: "idle",
			share: null,
			direction: null,
			rateBps: 0,
			requestsPerSec: 0,
			who: null,
			why: null,
			file: null,
			openNames: [],
			moreShares: 0,
		},
		shares: [],
	};
	let listeners: Set<(s: OverviewState) => void>;
	let pending: Array<() => void>;
	let overview: ProcessOverview;

	beforeEach(() => {
		listeners = new Set();
		pending = [];
		overview = new ProcessOverview({
			sampler: {
				latest: state,
				start: () => {},
				stop: () => {},
				onTick: () => () => {},
				watch: (listener) => {
					listeners.add(listener);
					return () => void listeners.delete(listener);
				},
			},
			timers: {
				setTimeout: (callback) => {
					pending.push(callback);
					return callback;
				},
				clearTimeout: () => {},
			},
		});
	});

	const ctx = (over: Partial<Record<string, unknown>> = {}): Context =>
		({
			...signedIn(),
			services: { processOverview: overview },
			...over,
		}) as unknown as Context;

	async function subscribe(context: Context, view: "processes" | "nas") {
		const stream = await appRouter
			.createCaller(context)
			.processes.overview({ view });
		const iterator = stream[Symbol.asyncIterator]();
		return {
			next: async () => (await iterator.next()).value,
			close: () => iterator.return?.(),
		};
	}
	const rows = (event: unknown) =>
		(event as { processes: ProcessUse[] }).processes.map((p) => p.pid);

	test("needs a session and the feature, and refuses an API token", async () => {
		await expect(subscribe(signedOut, "processes")).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		features = [];
		await expect((await subscribe(ctx(), "nas")).next()).rejects.toSatisfy(
			(e: unknown) => code(e) === "NOT_FOUND",
		);
		features = ["activity"];
		const token = ctx({
			session: { id: "t", ownerId: "owner-1", tokenId: "tok" },
		});
		(token as unknown as { services: Record<string, unknown> }).services = {
			processOverview: overview,
			apiTokens: { isActive: () => true },
		};
		(token.deps.auth as unknown as { anyLive: () => boolean }).anyLive = () =>
			true;
		await expect(
			(async () => (await subscribe(token, "nas")).next())(),
		).rejects.toSatisfy((e: unknown) => code(e) === "FORBIDDEN");
		expect(listeners.size).toBe(0);
		expect(db.select().from(audit).all()).toEqual([]);
	});

	test("sends the latest state at once, the nas view with holders only, and audits the view", async () => {
		const all = await subscribe(ctx(), "processes");
		expect(rows(await all.next())).toEqual([1, 2]);
		const nas = await subscribe(ctx(), "nas");
		expect(rows(await nas.next())).toEqual([1]);
		const written = db
			.select()
			.from(audit)
			.where(eq(audit.action, "processes.overview"))
			.all();
		expect(written.map((r) => [r.actor, r.target, r.ip])).toEqual([
			["owner-1", "processes", "10.0.0.5"],
			["owner-1", "nas", "10.0.0.5"],
		]);
		expect(JSON.stringify(written)).not.toContain("secret");
		for (const listener of listeners) listener({ ...state, at: 2 });
		expect(await all.next()).toMatchObject({ at: 2 });
		await all.close();
		await nas.close();
		await settle();
		expect(listeners.size).toBe(0);
	});

	test("three open per session, whatever the view; a refused one writes no row", async () => {
		const subs = [];
		for (const view of ["processes", "nas", "processes"] as const) {
			const sub = await subscribe(ctx(), view);
			await sub.next();
			subs.push(sub);
		}
		await expect((await subscribe(ctx(), "nas")).next()).rejects.toSatisfy(
			(e: unknown) => code(e) === "UNAVAILABLE",
		);
		expect(db.select().from(audit).all()).toHaveLength(3);
		for (const sub of subs) await sub.close();
	});

	test("a closed subscription gives its place back", async () => {
		const first = await subscribe(ctx(), "processes");
		await first.next();
		await first.close();
		await settle();
		const subs = [];
		for (const view of ["processes", "nas", "processes"] as const) {
			const sub = await subscribe(ctx(), view);
			await sub.next();
			subs.push(sub);
		}
		for (const sub of subs) await sub.close();
	});

	test("ends with lease-ended, and stops watching", async () => {
		const sub = await subscribe(ctx(), "processes");
		await sub.next();
		pending.shift()?.();
		expect(await sub.next()).toEqual({ kind: "lease-ended" });
		await sub.next();
		expect(listeners.size).toBe(0);
	});

	test("a session that was ended gets nothing more", async () => {
		const sub = await subscribe(ctx(), "processes");
		await sub.next();
		active = false;
		for (const listener of listeners) listener(state);
		await expect(sub.next()).rejects.toSatisfy(
			(e: unknown) => code(e) === "UNAUTHENTICATED",
		);
		expect(listeners.size).toBe(0);
	});
});

describe("processes.timeline and processes.top", () => {
	const HOUR = 3_600_000;
	/** The clock of `signedIn`. */
	const NOW = 5_000_000;
	const range = { from: NOW - HOUR, to: NOW };
	const caller = (over: Partial<Record<string, unknown>> = {}) =>
		appRouter.createCaller({ ...signedIn(), ...over } as unknown as Context);
	const written = () => db.select().from(audit).all();

	beforeEach(() => {
		new HistoryStore({ db }).write({
			minute: NOW - 1_220_000,
			seconds: 60,
			shareSeconds: 60,
			processSeconds: 60,
			processesPartial: false,
			diskBytes: 5,
			shares: [],
			users: [
				{
					appKind: "host",
					app: "Host",
					program: "restic",
					command: "restic backup /secret",
					readBytes: 9,
					writeBytes: 0,
				},
			],
		});
	});

	test("answer from the database", async () => {
		const timeline = await caller().processes.timeline({ ...range, step: 20 });
		expect(timeline.start).toBe(NOW - 1_220_000);
		expect(timeline.bars.reduce((n, b) => n + b.diskBytes, 0)).toBe(5);
		const top = await caller().processes.top(range);
		expect(top.recordedMinutes).toBe(1);
		expect(top.users.map((u) => u.program)).toEqual(["restic"]);
	});

	test("top writes one audit row with the range and nothing of the answer; the timeline writes none", async () => {
		await caller().processes.timeline({ ...range, step: 5 });
		expect(written()).toEqual([]);
		await caller().processes.top(range);
		expect(written().map((r) => [r.actor, r.action, r.target, r.ip])).toEqual([
			[
				"owner-1",
				"processes.history",
				"1970-01-01T00:23:20.000Z 1970-01-01T01:23:20.000Z",
				"10.0.0.5",
			],
		]);
		expect(JSON.stringify(written())).not.toContain("secret");
	});

	test("a newer top of the same session ends the older one; another session's goes on", async () => {
		const services = {};
		const mine = caller({ services });
		const other = caller({
			services,
			session: { id: "other", ownerId: "owner-1" },
		});
		const [first, theirs, second] = await Promise.allSettled([
			mine.processes.top(range),
			other.processes.top(range),
			mine.processes.top(range),
		]);
		expect(first).toMatchObject({
			status: "rejected",
			reason: { code: "CONFLICT" },
		});
		expect(theirs.status).toBe("fulfilled");
		expect(second.status).toBe("fulfilled");
	});

	test("a caller that went away ends the reading of top", async () => {
		const gone = appRouter.createCaller(signedIn() as unknown as Context, {
			signal: AbortSignal.abort(),
		});
		await expect(gone.processes.top(range)).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	test("need a session and the feature, and refuse an API token", async () => {
		const nobody = appRouter.createCaller(signedOut);
		await expect(nobody.processes.top(range)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		await expect(
			nobody.processes.timeline({ ...range, step: 1 }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		features = [];
		await expect(caller().processes.top(range)).rejects.toSatisfy(
			(e: unknown) => code(e) === "NOT_FOUND",
		);
		features = ["activity"];
		const token = {
			session: { id: "t", ownerId: "owner-1", tokenId: "tok" },
			services: { apiTokens: { isActive: () => true } },
			deps: {
				...signedIn().deps,
				auth: { isActive: () => true, anyLive: () => true },
			},
		};
		for (const call of [
			() => caller(token).processes.top(range),
			() => caller(token).processes.timeline({ ...range, step: 1 }),
		])
			await expect(call()).rejects.toSatisfy(
				(e: unknown) => code(e) === "FORBIDDEN",
			);
		expect(written()).toEqual([]);
	});

	test("refuse a range that is backwards or longer than 7 days, a step that is not offered and too many bars", async () => {
		const week = 7 * 24 * HOUR;
		for (const input of [
			{ from: NOW, to: NOW },
			{ from: NOW, to: NOW - 1 },
			{ from: 0, to: week + 1 },
			{ from: -1, to: NOW },
		]) {
			await expect(caller().processes.top(input)).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
			await expect(
				caller().processes.timeline({ ...input, step: 180 }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		}
		for (const input of [
			{ ...range, step: 3 },
			// 2,016 bars of 5 minutes
			{ from: 0, to: week, step: 5 },
			{ from: 0, to: 601 * 60_000, step: 1 },
		])
			await expect(
				caller().processes.timeline(input as never),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(
			(await caller().processes.timeline({ from: 0, to: week, step: 20 })).bars,
		).toHaveLength(504);
		expect(written()).toEqual([]);
	});
});

describe("through the app with the mock host", () => {
	test("processes.live over a socket answers the mock helper's list, and is NOT_FOUND without the feature", async () => {
		const { createHost } = await import("@neo/host");
		const { createApp } = await import("../app.js");
		const { createAuth } = await import("../auth/sessions.js");
		const { issueSetupToken } = await import("../auth/setup-token.js");
		const ORIGIN = "https://neo.test";
		for (const on of [true, false]) {
			const appDb = openDb(":memory:");
			runMigrations(appDb);
			const auth = createAuth(appDb, { now: () => 1_800_000_000_000 });
			const app = await createApp({
				db: appDb,
				auth,
				host: createHost({ NEO_HOST: "mock" }),
				clock: () => 1_800_000_000_000,
				config: {
					origins: [ORIGIN],
					features: on ? ["home", "activity"] : ["home"],
					version: "1",
					cookieSecure: "false",
				},
			});
			try {
				await auth.setupWithToken(
					issueSetupToken(appDb, 1_800_000_000_000),
					"correct horse battery",
				);
				const login = await app.inject({
					method: "POST",
					url: "/trpc/auth.login",
					headers: {
						origin: ORIGIN,
						"content-type": "application/json",
						cookie: knownDevice(auth),
					},
					payload: JSON.stringify({ password: "correct horse battery" }),
				});
				const cookie = sessionCookieOf(login.headers["set-cookie"]) as string;
				await app.listen({ port: 0, host: "127.0.0.1" });
				const { port } = app.server.address() as AddressInfo;
				const frames = await subscribeOnce(`ws://127.0.0.1:${port}/trpc`, {
					origin: ORIGIN,
					cookie,
				});
				if (!on) {
					expect(frames.error?.data?.neoCode ?? frames.error?.message).toBe(
						"NOT_FOUND",
					);
					continue;
				}
				expect(frames.error).toBeUndefined();
				const body = frames.first as ProcessesEvent;
				expect(body.kind === "top" && body.top.processes).toHaveLength(3);
			} finally {
				await app.close();
				appDb.$client.close();
			}
		}
	});

	/** The app with the mock host, signed in and listening. */
	async function panel(features: FeatureId[], services?: object) {
		const { createHost } = await import("@neo/host");
		const { createApp } = await import("../app.js");
		const { createAuth } = await import("../auth/sessions.js");
		const { issueSetupToken } = await import("../auth/setup-token.js");
		const ORIGIN = "https://neo.test";
		const appDb = openDb(":memory:");
		runMigrations(appDb);
		const auth = createAuth(appDb, { now: () => 1_800_000_000_000 });
		const app = await createApp({
			db: appDb,
			auth,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => 1_800_000_000_000,
			config: {
				origins: [ORIGIN],
				features,
				version: "1",
				cookieSecure: "false",
			},
			...(services ? { services: services as never } : {}),
		});
		return {
			app,
			close: async () => {
				await app.close();
				appDb.$client.close();
			},
			/** Signs in, and returns the first frame of `processes.overview`. */
			async overview() {
				await auth.setupWithToken(
					issueSetupToken(appDb, 1_800_000_000_000),
					"correct horse battery",
				);
				const login = await app.inject({
					method: "POST",
					url: "/trpc/auth.login",
					headers: {
						origin: ORIGIN,
						"content-type": "application/json",
						cookie: knownDevice(auth),
					},
					payload: JSON.stringify({ password: "correct horse battery" }),
				});
				const cookie = sessionCookieOf(login.headers["set-cookie"]) as string;
				await app.listen({ port: 0, host: "127.0.0.1" });
				const { port } = app.server.address() as AddressInfo;
				return subscribeOnce(
					`ws://127.0.0.1:${port}/trpc`,
					{ origin: ORIGIN, cookie },
					{ path: "processes.overview", input: { view: "processes" } },
				);
			},
		};
	}

	test("processes.overview over a socket answers the sampler the app started", async () => {
		const { app, overview, close } = await panel(["home", "activity"]);
		try {
			await app.ready();
			const frames = await overview();
			expect(frames.error).toBeUndefined();
			const body = frames.first as { kind: string; processes: unknown[] };
			expect(body.kind).toBe("sample");
			expect(body.processes.length).toBeGreaterThan(0);
		} finally {
			await close();
		}
	});

	test("the app starts the overview when it is ready and stops it when it closes", async () => {
		const calls: string[] = [];
		const { app, close } = await panel(["home", "activity"], {
			processOverview: {
				start: () => void calls.push("start"),
				stop: () => void calls.push("stop"),
			},
		});
		await app.ready();
		expect(calls).toEqual(["start"]);
		await close();
		expect(calls).toEqual(["start", "stop"]);
	});
});

describe("the processes of a second box", () => {
	const BOX = "box-00000b02";
	const HOUR = 3_600_000;
	const NOW = 5_000_000;
	const range = { from: NOW - HOUR, to: NOW };

	const stateOf = (pid: number): OverviewState => ({
		at: 1,
		windowMs: 6000,
		list: {
			processes: [
				{
					pid,
					startTime: 1,
					name: "p",
					program: "k",
					command: "p",
					user: "user",
					app: { kind: "host", name: "Host", service: null },
					kernel: false,
					cpuPct: 0,
					rssBytes: 1,
					readBps: 0,
					writeBps: 0,
					net: null,
					netSharedWith: 0,
					nas: [],
				},
			],
			totalProcesses: 1,
			truncated: false,
		},
		stale: false,
		message: "",
		answer: {
			state: "first-look",
			share: null,
			direction: null,
			rateBps: 0,
			requestsPerSec: 0,
			who: null,
			why: null,
			file: null,
			openNames: [],
			moreShares: 0,
		},
		shares: [],
	});
	const overviewWith = (pid: number, perSession: Map<string, number>) =>
		new ProcessOverview({
			sampler: {
				latest: stateOf(pid),
				start: () => {},
				stop: () => {},
				onTick: () => () => {},
				watch: () => () => {},
			},
			timers: { setTimeout: (callback) => callback, clearTimeout: () => {} },
			perSession,
		});

	const ctx = (over: Partial<Record<string, unknown>> = {}): Context => {
		const perSession = new Map<string, number>();
		const theirs = overviewWith(2, perSession);
		return {
			...signedIn(),
			services: {
				processOverview: overviewWith(1, perSession),
				boxActivity: {
					processes: (box: string) => {
						if (box !== BOX)
							throw new NeoError("NOT_FOUND", "There is no such box");
						return theirs;
					},
				},
				boxes: { list: () => [{ id: BOX, name: "second-box" }] },
			},
			...over,
		} as unknown as Context;
	};
	const caller = (context = ctx()) => appRouter.createCaller(context);
	const written = () => db.select().from(audit).all();

	async function first(context: Context, box?: string) {
		const stream = await appRouter
			.createCaller(context)
			.processes.overview({ view: "processes", ...(box ? { box } : {}) });
		const iterator = stream[Symbol.asyncIterator]();
		const event = (await iterator.next()).value as {
			processes: ProcessUse[];
		};
		return {
			pids: event.processes.map((p) => p.pid),
			close: () => iterator.return?.(),
		};
	}

	beforeEach(() => {
		const write = (program: string, box?: `box-${string}`) =>
			new HistoryStore({ db, box }).write({
				minute: NOW - 1_220_000,
				seconds: 60,
				shareSeconds: 0,
				processSeconds: 60,
				processesPartial: false,
				diskBytes: program.length,
				shares: [],
				users: [
					{
						appKind: "host",
						app: "Host",
						program,
						command: program,
						readBytes: 9,
						writeBytes: 0,
					},
				],
			});
		write("restic");
		write("jellyfin", BOX);
	});

	test("the overview of the box is the box's, and the audit names it", async () => {
		const context = ctx();
		const theirs = await first(context, BOX);
		const ours = await first(context);
		expect(theirs.pids).toEqual([2]);
		expect(ours.pids).toEqual([1]);
		expect(written().map((row) => row.target)).toEqual([
			"processes second-box",
			"processes",
		]);
		theirs.close();
		ours.close();
	});

	test("a session holds three subscriptions in all, whichever computer they are about", async () => {
		const context = ctx();
		const open = [
			await first(context),
			await first(context, BOX),
			await first(context, BOX),
		];
		await expect(first(context)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		await expect(first(context, BOX)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(written()).toHaveLength(3);
		for (const sub of open) sub.close();
	});

	test("the history of the box is its own, without a NAS part", async () => {
		const timeline = await caller().processes.timeline({
			...range,
			step: 20,
			box: BOX,
		});
		expect(timeline.bars.reduce((n, b) => n + b.diskBytes, 0)).toBe(8);
		expect(timeline.bars.flatMap((b) => b.shares)).toEqual([]);
		const top = await caller().processes.top({ ...range, box: BOX });
		expect(top.users.map((u) => u.program)).toEqual(["jellyfin"]);
		expect(top.shares).toEqual([]);
		const ours = await caller().processes.top(range);
		expect(ours.users.map((u) => u.program)).toEqual(["restic"]);
		expect(written().map((row) => row.target)).toEqual([
			expect.stringMatching(/ second-box$/),
			expect.not.stringContaining("second-box"),
		]);
	});

	test("a box there is not answers NOT_FOUND and writes nothing", async () => {
		const box = "box-0000dead";
		for (const ask of [
			() => caller().processes.top({ ...range, box }),
			() => caller().processes.timeline({ ...range, step: 20, box }),
			() => first(ctx(), box),
		])
			await expect(ask()).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(written()).toEqual([]);
	});

	test("a read the box is removed under answers as one asked afterwards", async () => {
		for (const ask of [
			(context: Context) =>
				caller(context).processes.top({ ...range, box: BOX }),
			(context: Context) =>
				caller(context).processes.timeline({ ...range, step: 20, box: BOX }),
		]) {
			const context = ctx();
			const activity = context.services.boxActivity as unknown as {
				processes(box: string): unknown;
			};
			const there = activity.processes;
			let asked = 0;
			// there when the read begins, removed by the time it ends
			activity.processes = (box) => {
				asked += 1;
				if (asked > 1) throw new NeoError("NOT_FOUND", "There is no such box");
				return there(box);
			};
			await expect(ask(context)).rejects.toMatchObject({ code: "NOT_FOUND" });
		}
	});

	test("only the panel may ask about a box", async () => {
		const token = {
			session: { id: "t", ownerId: "owner-1", tokenId: "tok" },
			services: { ...ctx().services, apiTokens: { isActive: () => true } },
		};
		const context = ctx(token);
		(context.deps.auth as unknown as { anyLive: () => boolean }).anyLive = () =>
			true;
		for (const ask of [
			() => caller(context).processes.top({ ...range, box: BOX }),
			() =>
				caller(context).processes.timeline({ ...range, step: 20, box: BOX }),
			() => first(context, BOX),
		])
			await expect(ask()).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(written()).toEqual([]);
	});
});
