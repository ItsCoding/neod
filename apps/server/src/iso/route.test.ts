import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";

// beforeEach hashes a password (argon2) and starts an app, the upload test waits for a job: under the load of the whole
// suite the default 5 s / 10 s limits were the flake. The waits below are bounded well inside these.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const OP = "11111111-1111-4111-8111-111111111111";

let dir: string;
let app: FastifyInstance;
let cookie: string;
let csrf: string;
const cleanup: Array<() => Promise<void> | void> = [];

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-isoroute-"));
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0 });
	app = await createApp({
		db,
		auth,
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => T0,
		uploads: { dir: join(dir, "uploads") },
		config: {
			origins: [ORIGIN],
			features: ["machines"],
			version: "9.9.9",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
		rmSync(dir, { recursive: true, force: true });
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
	cookie = sessionCookieOf(login.headers["set-cookie"]) as string;
	csrf = (login.json().result.data as { csrfToken: string }).csrfToken;
});
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

const call = (path: string, body: unknown, method: "POST" | "GET" = "POST") =>
	app.inject({
		method,
		url:
			method === "GET"
				? `/trpc/${path}${body === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(body))}`}`
				: `/trpc/${path}`,
		headers: {
			origin: ORIGIN,
			cookie,
			"x-neo-csrf": csrf,
			...(method === "POST" ? { "content-type": "application/json" } : {}),
		},
		payload: method === "POST" ? JSON.stringify(body) : undefined,
	});
const data = <T>(res: { json(): unknown }) =>
	(res.json() as { result: { data: T } }).result.data;
const put = (
	uploadId: string,
	offset: number | string,
	bytes: Buffer,
	headers: Record<string, string> = {},
) =>
	app.inject({
		method: "PUT",
		url: `/upload/iso/${uploadId}`,
		headers: {
			origin: ORIGIN,
			cookie,
			"x-neo-csrf": csrf,
			"x-neo-offset": String(offset),
			"content-type": "application/octet-stream",
			...headers,
		},
		payload: bytes,
	});

const bytes = Buffer.alloc(3000, 7);

async function begin(name = "up.iso", sizeBytes = bytes.length) {
	const res = await call("iso.upload.begin", { name, sizeBytes });
	expect(res.statusCode).toBe(200);
	return data<{ uploadId: string }>(res).uploadId;
}

describe("PUT /upload/iso/:id", () => {
	test("no session is 401, no or wrong CSRF token is 403, a foreign Origin is 403", async () => {
		const id = await begin();
		expect((await put(id, 0, bytes, { cookie: "" })).statusCode).toBe(401);
		expect((await put(id, 0, bytes, { "x-neo-csrf": "nope" })).statusCode).toBe(
			403,
		);
		expect((await put(id, 0, bytes, { "x-neo-csrf": "" })).statusCode).toBe(
			403,
		);
		expect(
			(await put(id, 0, bytes, { origin: "https://evil.test" })).statusCode,
		).toBe(403);
		const missingOrigin = await app.inject({
			method: "PUT",
			url: `/upload/iso/${id}`,
			headers: {
				cookie,
				"x-neo-csrf": csrf,
				"x-neo-offset": "0",
				"content-type": "application/octet-stream",
			},
			payload: bytes,
		});
		expect(missingOrigin.statusCode).toBe(403);
		const status = await call("iso.upload.status", { uploadId: id }, "GET");
		expect(data<{ receivedBytes: number }>(status).receivedBytes).toBe(0);
	});

	test("chunks, wrong offset (409 with receivedBytes), too big (413), unknown id (404)", async () => {
		const id = await begin();
		const first = await put(id, 0, bytes.subarray(0, 1000));
		expect(first.statusCode).toBe(204);
		expect(first.headers["x-neo-received"]).toBe("1000");
		const wrong = await put(id, 0, bytes.subarray(0, 1000));
		expect(wrong.statusCode).toBe(409);
		expect(wrong.json()).toEqual({ receivedBytes: 1000 });
		const big = await put(id, 1000, Buffer.alloc(5000));
		expect(big.statusCode).toBe(413);
		expect((await put(id, "abc", bytes)).statusCode).toBe(400);
		expect((await put("f".repeat(32), 0, bytes)).statusCode).toBe(404);
		expect((await put("..%2F..%2Fetc", 0, bytes)).statusCode).toBe(404);
		const status = await call("iso.upload.status", { uploadId: id }, "GET");
		expect(data<{ receivedBytes: number }>(status).receivedBytes).toBe(1000);
	});

	test("upload, finish with checksum, the job copies it into the library", async () => {
		const id = await begin("fresh.iso");
		expect((await put(id, 0, bytes)).statusCode).toBe(204);
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		const finish = await call("iso.upload.finish", {
			uploadId: id,
			sha256,
		});
		expect(finish.statusCode).toBe(200);
		expect(data<{ jobId: string }>(finish).jobId).toBeTruthy();

		// The job runs beside the request; wait for its result for a bounded time, not for a fixed number of polls.
		let found: { name: string; sizeBytes: number } | undefined;
		await vi.waitFor(
			async () => {
				found = data<Array<{ name: string; sizeBytes: number }>>(
					await call("iso.list", undefined, "GET"),
				).find((x) => x.name === "fresh.iso");
				expect(found).toBeDefined();
			},
			{ timeout: 30_000, interval: 50 },
		);
		expect(found?.sizeBytes).toBe(bytes.length);
		// The job removes the staging file after the library lists the copy: wait for it too, bounded by time.
		await vi.waitFor(
			() => {
				expect(existsSync(join(dir, "uploads", `${id}.part`))).toBe(false);
			},
			{ timeout: 30_000, interval: 50 },
		);
	}, 90_000);

	test("finish before the upload is complete is a CONFLICT and keeps the file", async () => {
		const id = await begin();
		await put(id, 0, bytes.subarray(0, 100));
		const finish = await call("iso.upload.finish", { uploadId: id });
		expect(finish.statusCode).toBe(409);
		expect(existsSync(join(dir, "uploads", `${id}.part`))).toBe(true);
	});

	test("abort deletes the staging file", async () => {
		const id = await begin();
		await put(id, 0, bytes.subarray(0, 100));
		expect((await call("iso.upload.abort", { uploadId: id })).statusCode).toBe(
			200,
		);
		expect(existsSync(join(dir, "uploads", `${id}.part`))).toBe(false);
	});
});

describe("machines.iso list and delete", () => {
	test("list shows usedBy; deleting an image of a running machine is a CONFLICT, of a stopped one ejects it", async () => {
		const list = async () =>
			data<Array<{ name: string; usedBy: Array<{ machine: string }> }>>(
				await call("iso.list", undefined, "GET"),
			);
		const before = await list();
		const used = before.find((i) => i.usedBy.length > 0);
		expect(used).toBeTruthy();
		const machine = used?.usedBy[0]?.machine as string;
		const state = data<Array<{ name: string; state: string }>>(
			await call("machines.list", undefined, "GET"),
		).find((m) => m.name === machine)?.state;

		const del = await call("iso.delete", {
			name: used?.name,
			pool: "neo-iso",
		});
		if (state === "stopped") {
			expect(del.statusCode).toBe(200);
			expect((await list()).some((i) => i.name === used?.name)).toBe(false);
		} else {
			expect(del.statusCode).toBe(409);
			expect((await list()).some((i) => i.name === used?.name)).toBe(true);
		}
		// an unused image can always go
		const free = before.find((i) => i.usedBy.length === 0);
		expect(
			(await call("iso.delete", { name: free?.name, pool: "neo-iso" }))
				.statusCode,
		).toBe(200);
		expect(
			(await call("iso.delete", { name: free?.name, pool: "neo-iso" }))
				.statusCode,
		).toBe(404);
		expect(
			(await call("iso.delete", { name: "x.iso", pool: "neo-nas" })).statusCode,
		).toBe(400);
		expect(
			(await call("iso.delete", { name: "../x", pool: "neo-iso" })).statusCode,
		).toBe(400);
	});
});

describe("machines.delete", () => {
	test("deletes a stopped machine; unknown and hostile names are refused", async () => {
		const machines = data<Array<{ name: string; state: string }>>(
			await call("machines.list", undefined, "GET"),
		);
		const stopped = machines.find((m) => m.state === "stopped");
		expect(stopped).toBeTruthy();
		const res = await call("machines.delete", {
			name: stopped?.name,
			deleteDisks: true,
			opId: OP,
		});
		expect(res.statusCode).toBe(200);
		expect(
			data<Array<{ name: string }>>(
				await call("machines.list", undefined, "GET"),
			).some((m) => m.name === stopped?.name),
		).toBe(false);
		expect(
			(
				await call("machines.delete", {
					name: "nope",
					deleteDisks: false,
					opId: "22222222-2222-4222-8222-222222222222",
				})
			).statusCode,
		).toBe(404);
		expect(
			(
				await call("machines.delete", {
					name: "-rf",
					deleteDisks: false,
					opId: "33333333-3333-4333-8333-333333333333",
				})
			).statusCode,
		).toBe(400);
	});
});
