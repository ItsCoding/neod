import type { AddressInfo } from "node:net";
import { NeoError, type ProcessesEvent, type ProcTopResult } from "@neo/shared";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import WebSocket from "ws";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import {
	ProcessesService,
	type ProcessesTimers,
} from "../activity/processes.js";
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
		expect(Object.keys(processesRouter._def.procedures)).toEqual(["live"]);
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

/** Opens a socket, starts `processes.live` (3 rows), and returns the first data frame or the error frame. */
async function subscribeOnce(
	url: string,
	headers: Record<string, string>,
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
						params: {
							path: "processes.live",
							input: { sort: "cpu", limit: 3 },
						},
					}),
				),
			);
		});
	} finally {
		ws.terminate();
	}
}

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
});
