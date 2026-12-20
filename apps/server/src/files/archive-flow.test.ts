import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { createHost } from "@neo/host";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { lanOf, signIn } from "../../test/signin.js";
import type { Auth } from "../auth/sessions.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { type Csrf, createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import type { PanelPolicy } from "../panel-policy.js";
import { appRouter } from "../routers/index.js";
import { createRefusalAudit } from "../terminal/ws.js";
import { createLocalExecutor, HelperUnavailable } from "./executor.js";
import { type ArchiveTicketValue, registerFilesRoutes } from "./routes.js";
import { FilesService } from "./service.js";
import { Tickets } from "./tickets.js";
import { readZip } from "./zip-test-support.js";

// The whole way of a zip download: `files.archivePrepare` (the gate, the plan, the ticket) and `GET /api/files/archive`.

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";
const ORIGIN = "https://neo.example.test";

let root = "";
let app: FastifyInstance;
let db: ReturnType<typeof openDb>;
let tickets: Tickets<ArchiveTicketValue>;
let service: FilesService;
let caller: ReturnType<typeof appRouter.createCaller>;
let sessionId = "";
let cookieOk = true;
const clock = { now: T0 };
const refusal = vi.fn();

const sha = (data: Buffer | string) =>
	createHash("sha256").update(data).digest("hex");

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "neo-files-archive-flow-"));
	cookieOk = true;
	clock.now = T0;
	refusal.mockClear();
	db = openDb(":memory:");
	runMigrations(db);
	const realAuth = createAuth(db, { now: () => clock.now });
	await realAuth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(realAuth, PASSWORD, "127.0.0.1", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	const { session } = login;
	sessionId = session.id;
	const csrf = createCsrf(db, T0);
	tickets = new Tickets<ArchiveTicketValue>({ clock: () => clock.now });
	service = new FilesService({
		user: "tester",
		maxUploadBytes: 1024 * 1024,
		executor: createLocalExecutor({ root, user: "tester" }),
	});
	const ctx = {
		deps: {
			db,
			auth: realAuth,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => clock.now,
			config: {
				origins: [],
				features: ["home", "terminal"],
				version: "1",
				cookieSecure: "false",
			},
		},
		csrf,
		services: { files: service, archiveTickets: tickets },
		session,
		ip: "127.0.0.1",
		network: "lan",
		peer: "127.0.0.1" as string | undefined,
		forwardedProto: undefined as string | undefined,
		policy: { transportMode: () => "interim" },
		refusal: createRefusalAudit(db, () => clock.now),
		csrfHeader: csrf.token(session.id) as string | undefined,
	} as unknown as Context;
	caller = appRouter.createCaller(ctx);

	const routeAuth = {
		validate: (cookie: string) =>
			cookieOk && cookie.includes("neo_session=ok")
				? { id: sessionId, ownerId: "owner1" }
				: null,
		isActive: () => true,
	} as unknown as Auth;
	app = Fastify();
	registerFilesRoutes(
		app,
		{
			db,
			clock: () => clock.now,
			auth: routeAuth,
			networkOf: lanOf,
			csrf: { token: () => "t", valid: () => true } as unknown as Csrf,
			policy: {
				allowedOrigins: () => [ORIGIN],
				hostAllowed: () => true,
				transportMode: () => "interim",
				clientIp: () => "9.9.9.9",
			} as unknown as PanelPolicy,
			refusal,
			peerAddress: () => "127.0.0.1",
			service: () => service,
			archiveTickets: tickets,
			enabled: () => true,
		},
		1024 * 1024,
	);
	await app.ready();

	mkdirSync(join(root, "data/tree/sub"), { recursive: true });
	writeFileSync(join(root, "data/tree/a.txt"), "hello");
	writeFileSync(join(root, "data/tree/sub/b.bin"), Buffer.alloc(200_000, 5));
	writeFileSync(join(root, "data/one.txt"), "one");
});
afterEach(async () => {
	await app.close();
	db.$client.close();
	rmSync(root, { recursive: true, force: true });
});

const download = (
	ticket: string,
	headers: Record<string, string> = { origin: ORIGIN },
) =>
	app.inject({
		method: "GET",
		url: `/api/files/archive?ticket=${ticket}`,
		headers: { cookie: "neo_session=ok", ...headers },
	});
const rows = () =>
	db
		.select()
		.from(audit)
		.all()
		.filter((r) => r.action.startsWith("files.archive"));

describe("files.archivePrepare and GET /api/files/archive", () => {
	test("plans the zip, hands out a ticket, and the download is that zip, whole, with its length announced", async () => {
		const prepared = await caller.files.archivePrepare({
			dir: "/data",
			names: ["tree", "one.txt"],
		});
		expect(prepared).toMatchObject({
			name: "data.zip",
			entries: 5,
			bytes: 5 + 200_000 + 3,
			skipped: { links: 0, special: 0, mounts: 0, unreadable: 0 },
		});
		expect(prepared.ticket).toMatch(/^[A-Za-z0-9_-]{22}$/);
		const res = await download(prepared.ticket);
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-length"]).toBe(String(prepared.size));
		expect(res.rawPayload.length).toBe(prepared.size);
		expect(res.headers["content-disposition"]).toContain('filename="data.zip"');
		expect(res.headers["cache-control"]).toBe("no-store");
		const entries = Object.fromEntries(
			readZip(res.rawPayload).map((e) => [e.name, e]),
		);
		expect(sha(entries["tree/sub/b.bin"]?.data as Buffer)).toBe(
			sha(Buffer.alloc(200_000, 5)),
		);
		expect(entries["one.txt"]?.data.toString()).toBe("one");
		expect(rows().map((r) => r.action)).toEqual(["files.archive"]);
		expect(rows()[0]?.target).toBe("/data (2 items: tree, one.txt)");
	});

	test("a ticket works once", async () => {
		const { ticket } = await caller.files.archivePrepare({
			dir: "/data",
			names: ["one.txt"],
		});
		expect((await download(ticket)).statusCode).toBe(200);
		const again = await download(ticket);
		expect(again.statusCode).toBe(404);
		expect(again.json().error).toMatch(/not ready any more/);
	});

	test("a ticket is gone after a minute", async () => {
		const { ticket } = await caller.files.archivePrepare({
			dir: "/data",
			names: ["one.txt"],
		});
		clock.now += 61_000;
		expect((await download(ticket)).statusCode).toBe(404);
	});

	test("a ticket of another session gives nothing, and is not used up by the attempt", async () => {
		const { ticket } = await caller.files.archivePrepare({
			dir: "/data",
			names: ["one.txt"],
		});
		const real = sessionId;
		sessionId = "someone-else";
		expect((await download(ticket)).statusCode).toBe(404);
		sessionId = real;
		expect((await download(ticket)).statusCode).toBe(200);
	});

	test("guesses and malformed tickets are refused", async () => {
		expect((await download("x")).statusCode).toBe(400);
		expect((await download(`${"a".repeat(22)}`)).statusCode).toBe(404);
		expect((await download("../../etc/passwd")).statusCode).toBe(400);
	});

	test("the download has the gate of the other file routes", async () => {
		const { ticket } = await caller.files.archivePrepare({
			dir: "/data",
			names: ["one.txt"],
		});
		cookieOk = false;
		expect((await download(ticket)).statusCode).toBe(401);
		cookieOk = true;
		expect(
			(await download(ticket, { origin: "https://evil.test" })).statusCode,
		).toBe(403);
		expect(
			(
				await download(ticket, {
					origin: ORIGIN,
					"sec-fetch-site": "cross-site",
				})
			).statusCode,
		).toBe(403);
		// none of the refusals used the ticket up
		expect((await download(ticket)).statusCode).toBe(200);
	});

	test("what is left out is counted in the plan and absent from the zip", async () => {
		symlinkSync("/etc/hostname", join(root, "data/tree/outside"));
		symlinkSync(".", join(root, "data/tree/loop"));
		const prepared = await caller.files.archivePrepare({
			dir: "/data",
			names: ["tree"],
		});
		expect(prepared.skipped.links).toBe(2);
		const names = readZip((await download(prepared.ticket)).rawPayload).map(
			(e) => e.name,
		);
		expect(names.some((n) => /outside|loop/.test(n))).toBe(false);
	});

	test("a refusal is a message at prepare time, audited, and makes no ticket", async () => {
		await expect(
			caller.files.archivePrepare({ dir: "/data", names: ["nothing-here"] }),
		).rejects.toThrow();
		await expect(
			caller.files.archivePrepare({ dir: "/missing", names: ["x"] }),
		).rejects.toThrow(/Not found/);
		expect(tickets.size).toBe(0);
		expect(rows().map((r) => r.action)).toEqual([
			"files.archive.failed",
			"files.archive.failed",
		]);
	});

	test("the choice is validated: names, count, duplicates, paths", async () => {
		const bad = [
			{ dir: "/data", names: [] },
			{ dir: "/data", names: ["a", "a"] },
			{ dir: "/data", names: [".."] },
			{ dir: "/data", names: ["a/b"] },
			{ dir: "data", names: ["a"] },
			{ dir: "/data/../etc", names: ["a"] },
			{ dir: "/data", names: Array.from({ length: 501 }, (_, i) => `n${i}`) },
		];
		for (const input of bad) {
			await expect(caller.files.archivePrepare(input)).rejects.toThrow();
		}
		expect(tickets.size).toBe(0);
	});

	test("at most 32 downloads wait at once", async () => {
		for (let i = 0; i < 32; i++) {
			await caller.files.archivePrepare({ dir: "/data", names: ["one.txt"] });
		}
		await expect(
			caller.files.archivePrepare({ dir: "/data", names: ["one.txt"] }),
		).rejects.toThrow(/Too many downloads/);
		clock.now += 61_000;
		await expect(
			caller.files.archivePrepare({ dir: "/data", names: ["one.txt"] }),
		).resolves.toBeDefined();
	});

	test("no fresh login is asked for hours after the sign-in", async () => {
		clock.now += 13 * 3_600_000;
		await expect(
			caller.files.archivePrepare({ dir: "/data", names: ["one.txt"] }),
		).resolves.toBeDefined();
	});
});

describe("transfer slots", () => {
	test("a zip holds one of the transfer slots until the response is over; a cut-off gives it back", async () => {
		const small = new FilesService({
			user: "tester",
			maxUploadBytes: 1024,
			maxTransfers: 1,
			executor: createLocalExecutor({ root, user: "tester" }),
		});
		const first = await small.archive({ dir: "/data", names: ["tree"] });
		await expect(
			small.archive({ dir: "/data", names: ["one.txt"] }),
		).rejects.toThrow(/Too many transfers/);
		first.abort();
		first.body.destroy();
		first.done();
		const second = await small.archive({ dir: "/data", names: ["one.txt"] });
		second.abort();
		second.body.destroy();
		second.done();
	});

	test("a zip whose planning does not answer in time is stopped and the slot is free again", async () => {
		const stuck = new FilesService({
			user: "tester",
			maxUploadBytes: 1024,
			maxTransfers: 1,
			archivePlanMs: 50,
			executor: {
				// A call that never answers, like a machine that hangs: stopping it ends the wait, as the real executors do.
				start: async () => {
					let fail: (error: Error) => void = () => {};
					const header = new Promise<never>((_, reject) => {
						fail = reject;
					});
					return {
						header,
						body: Readable.from([]),
						stdin: new PassThrough(),
						abort: () => fail(new HelperUnavailable("stopped")),
						exited: new Promise<number | null>(() => {}),
					};
				},
			},
		});
		await expect(
			stuck.archive({ dir: "/data", names: ["tree"] }),
		).rejects.toThrow(/did not answer in time/);
		await expect(
			stuck.archive({ dir: "/data", names: ["tree"] }),
		).rejects.toThrow(/did not answer in time/);
	});
});

describe("files.copy", () => {
	test("copies a folder through the terminal gate and audits the move of names, not contents", async () => {
		const result = await caller.files.copy({
			from: "/data/tree",
			to: "/data/tree-copy",
		});
		expect(result).toMatchObject({ entries: 4, bytes: 200_005 });
		expect(sha(readFileSync(join(root, "data/tree-copy/sub/b.bin")))).toBe(
			sha(Buffer.alloc(200_000, 5)),
		);
		const row = db
			.select()
			.from(audit)
			.all()
			.find((r) => r.action === "files.copy");
		expect(row?.target).toBe("/data/tree -> /data/tree-copy");
	});

	test("a name that is taken is refused and audited as failed", async () => {
		await expect(
			caller.files.copy({ from: "/data/one.txt", to: "/data/tree/a.txt" }),
		).rejects.toThrow(/Already exists/);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
		).toContain("files.copy.failed");
	});

	test("a copy that takes too long is stopped and the slot is free again", async () => {
		const stuck = new FilesService({
			user: "tester",
			maxUploadBytes: 1024,
			maxTransfers: 1,
			copyMaxMs: 50,
			executor: {
				start: async () => {
					let fail: (error: Error) => void = () => {};
					const header = new Promise<never>((_, reject) => {
						fail = reject;
					});
					return {
						header,
						body: Readable.from([]),
						stdin: new PassThrough(),
						abort: () => fail(new HelperUnavailable("stopped")),
						exited: new Promise<number | null>(() => {}),
					};
				},
			},
		});
		await expect(stuck.copy("/a", "/b")).rejects.toThrow(/took longer than/);
		await expect(stuck.copy("/a", "/b")).rejects.toThrow(/took longer than/);
	});
});
