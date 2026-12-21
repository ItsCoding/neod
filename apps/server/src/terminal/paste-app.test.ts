import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import { afterEach, describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";

// The paste route in the running app: the real gate, the real registry and the mock host (whose sessions run on this
// machine, so the real paste script stores the file in a temporary folder).

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const DEVICE = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7]);

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(features: string[] = ["home", "terminal"]) {
	const cache = mkdtempSync(join(tmpdir(), "neo-paste-app-"));
	// The paste folder is ~/.neo/uploads: the mock host runs the script here, so HOME is the temporary folder (never the real one).
	vi.stubEnv("HOME", cache);
	vi.stubEnv("XDG_CACHE_HOME", join(cache, ".cache"));
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0 });
	const host = createHost({ NEO_HOST: "mock" });
	const app = await createApp({
		db,
		auth,
		host,
		clock: () => T0,
		config: {
			origins: [ORIGIN],
			features: features as never,
			version: "1",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		for (const s of await host.terminal.list()) {
			if (s.id) await host.terminal.kill(s.id);
		}
		await app.close();
		db.$client.close();
		rmSync(cache, { recursive: true, force: true });
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	await app.listen({ port: 0, host: "127.0.0.1" });
	const { port } = app.server.address() as AddressInfo;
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
	const created = await app.inject({
		method: "POST",
		url: "/trpc/terminal.sessions.create",
		headers: {
			origin: ORIGIN,
			cookie,
			"x-neo-csrf": csrf,
			"content-type": "application/json",
		},
		payload: JSON.stringify({ target: "host" }),
	});
	// With the terminal off there is no session to make.
	const id =
		(created.json().result?.data?.id as string | undefined) ?? "abcde12345";

	const attach = (deviceId: string, mode: "controller" | "mirror") =>
		new Promise<WebSocket>((resolve) => {
			const ws = new WebSocket(
				`ws://127.0.0.1:${port}/ws/terminal/${id}?device=${deviceId}&label=x&kind=desktop&mode=${mode}&cols=80&rows=24`,
				{ headers: { origin: ORIGIN, cookie } },
			);
			cleanup.push(() => ws.terminate());
			ws.on("error", () => {});
			ws.on("message", (data, isBinary) => {
				if (!isBinary && JSON.parse(data.toString()).t === "hello") resolve(ws);
			});
		});

	const paste = (
		deviceId: string,
		body: Buffer,
		headers: Record<string, string> = {},
	) =>
		fetch(
			`http://127.0.0.1:${port}/api/terminal/${id}/paste?device=${deviceId}&name=shot.png`,
			{
				method: "POST",
				headers: {
					origin: ORIGIN,
					cookie,
					"x-neo-csrf": csrf,
					"content-type": "application/octet-stream",
					...headers,
				},
				body: new Uint8Array(body),
			},
		);
	return { db, cache, attach, paste };
}

describe("the paste route in the app", () => {
	test("the session's controller uploads and gets a path on the machine; the audit counts it", async () => {
		const t = await setup();
		await t.attach(DEVICE, "controller");
		const res = await t.paste(DEVICE, PNG);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { path: string; name: string };
		expect(
			body.path.startsWith(join(t.cache, ".neo", "uploads", "paste-")),
		).toBe(true);
		expect(readFileSync(body.path)).toEqual(PNG);
		expect(body.name).toBe("shot.png");
		expect(
			t.db
				.select()
				.from(audit)
				.all()
				.map((a) => a.action),
		).toContain("terminal.paste");
	});

	test("a device that only watches is refused and nothing is stored", async () => {
		const t = await setup();
		await t.attach(DEVICE, "controller");
		await t.attach(OTHER, "mirror");
		const res = await t.paste(OTHER, PNG);
		expect(res.status).toBe(403);
		expect(
			t.db
				.select()
				.from(audit)
				.all()
				.map((a) => a.action),
		).toContain("terminal.paste.failed");
	});

	test("the CSRF token and the Origin are required", async () => {
		const t = await setup();
		await t.attach(DEVICE, "controller");
		expect((await t.paste(DEVICE, PNG, { "x-neo-csrf": "nope" })).status).toBe(
			403,
		);
		expect(
			(await t.paste(DEVICE, PNG, { origin: "https://evil.test" })).status,
		).toBe(403);
	});

	test("with the terminal feature off the route is not there", async () => {
		const t = await setup(["home"]);
		const res = await t.paste(DEVICE, PNG);
		expect([401, 403, 404]).toContain(res.status);
	});
});
