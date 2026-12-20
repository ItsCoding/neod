import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";

// Wiring: what main.ts passes to createApp is what makes the internal Drop socket exist. The tests of the API build it by hand.

let dir: string;
let socket: string;
let app: FastifyInstance | undefined;
let db: ReturnType<typeof openDb>;

beforeEach(() => {
	// short: a unix socket path is limited to about 104 bytes
	dir = mkdtempSync(join(tmpdir(), "neo-dw-"));
	socket = join(dir, "run", "api.sock");
	db = openDb(":memory:");
	runMigrations(db);
});
afterEach(async () => {
	await app?.close();
	app = undefined;
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

async function start(apiSocket: string | undefined) {
	app = await createApp({
		db,
		auth: createAuth(db, { now: () => 1_800_000_000_000 }),
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => 1_800_000_000_000,
		config: {
			port: 8080,
			origins: ["http://127.0.0.1:8080"],
			features: ["home"],
			version: "9.9.9",
			cookieSecure: "auto",
		},
		drop: { dir: join(dir, "drop"), apiSocket },
	});
	await app.ready();
}

const ask = (path: string): Promise<{ status: number; body: string }> =>
	new Promise((resolve, reject) => {
		const req = request({ socketPath: socket, path }, (res) => {
			let body = "";
			res.on("data", (c) => {
				body += c;
			});
			res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
		});
		req.on("error", reject);
		req.end();
	});

describe("the internal Drop socket", () => {
	test("listens with mode 0660 when a socket is configured, and answers /config", async () => {
		await start(socket);
		expect(statSync(socket).mode & 0o777).toBe(0o660);
		const res = await ask("/config");
		expect(res.status).toBe(200);
		expect(JSON.parse(res.body)).toEqual({ hostname: null });
		expect((await ask("/anything")).status).toBe(404);
	});

	test("neod still starts when the socket cannot be made (Drop's public side is down, nothing else)", async () => {
		// a FILE where the socket's folder should be: mkdir fails, as it does when /run/neo-drop is missing and read-only
		writeFileSync(join(dir, "blocker"), "x");
		await start(join(dir, "blocker", "api.sock"));
		const health = await app?.inject({ method: "GET", url: "/healthz" });
		expect(health?.statusCode).toBe(200);
	});

	test("does not exist without a configured socket", async () => {
		await start(undefined);
		expect(() => statSync(socket)).toThrow();
	});

	test("is gone when the app is closed", async () => {
		await start(socket);
		await app?.close();
		app = undefined;
		await expect(ask("/config")).rejects.toThrow();
	});
});
