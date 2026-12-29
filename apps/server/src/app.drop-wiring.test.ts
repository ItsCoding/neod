import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import { DEFAULT_DROP_SETTINGS } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../test/signin.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { writeDropSettings } from "./settings/drop.js";

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";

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

describe("Drop's secret store", () => {
	test("is the app's: the address of a new link is shown again to the signed-in owner", async () => {
		const origin = "http://127.0.0.1:8080";
		const auth = createAuth(db, { now: () => T0 });
		writeDropSettings(
			db,
			{ ...DEFAULT_DROP_SETTINGS, publicHostname: "drop.example.test" },
			T0,
		);
		app = await createApp({
			db,
			auth,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => T0,
			dataKey: Buffer.alloc(32, 5),
			config: {
				port: 8080,
				origins: [origin],
				features: ["home"],
				version: "9.9.9",
				cookieSecure: "false",
			},
			drop: { dir: join(dir, "drop") },
		});
		await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
		const headers = { origin, "content-type": "application/json" };
		const login = await app.inject({
			method: "POST",
			url: "/trpc/auth.login",
			headers: { ...headers, cookie: knownDevice(auth) },
			payload: JSON.stringify({ password: PASSWORD }),
		});
		expect(login.statusCode).toBe(200);
		const call = (path: string, input: unknown) =>
			(app as FastifyInstance).inject({
				method: "POST",
				url: `/trpc/${path}`,
				headers: {
					...headers,
					cookie: sessionCookieOf(login.headers["set-cookie"]) as string,
					"x-neo-csrf": login.json().result.data.csrfToken as string,
				},
				payload: JSON.stringify(input),
			});
		const made = (
			await call("drop.links.create", { kind: "upload", title: "Trip" })
		).json().result.data;
		const again = await call("drop.links.address", { id: made.link.id });
		expect(again.json().result.data).toEqual({ url: made.url });
	});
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
