import { createHost } from "@neo/host";
import { KnownHost } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, knownHost } from "../db/schema.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	const clock = { t: T0 };
	const auth = createAuth(db, { now: () => clock.t });
	const app = await createApp({
		db,
		auth,
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => clock.t,
		config: {
			origins: [ORIGIN],
			features: ["home"],
			version: "1",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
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
	const cookie = sessionCookieOf(login.headers["set-cookie"]) as string;
	const csrf = login.json().result.data.csrfToken as string;
	const remove = (body: unknown) =>
		app.inject({
			method: "POST",
			url: "/trpc/knownHosts.remove",
			headers: {
				origin: ORIGIN,
				cookie,
				"x-neo-csrf": csrf,
				"content-type": "application/json",
			},
			payload: JSON.stringify(body),
		});
	const list = () =>
		app.inject({ url: "/trpc/knownHosts.list", headers: { cookie } });
	return { db, remove, list, clock };
}

const row = (host: string, port: number, keyType: string) => ({
	host,
	port,
	keyType,
	fingerprint: "SHA256:abc",
	publicKey: `${keyType} AAAA`,
	firstSeenAt: T0,
});

describe("knownHosts router", () => {
	test("lists the stored hosts without the key material and removes by host and port", async () => {
		const { db, remove, list } = await setup();
		db.insert(knownHost)
			.values([
				row("b.example", 22, "ssh-ed25519"),
				row("a.example", 2222, "ssh-ed25519"),
				row("a.example", 2222, "ssh-rsa"),
			])
			.run();
		const listed = (await list()).json().result.data;
		expect(
			KnownHost.array()
				.parse(listed)
				.map((h) => `${h.host}:${h.port}:${h.keyType}`),
		).toEqual([
			"a.example:2222:ssh-ed25519",
			"a.example:2222:ssh-rsa",
			"b.example:22:ssh-ed25519",
		]);
		expect(JSON.stringify(listed)).not.toContain("AAAA");

		expect(
			(await remove({ host: "a.example", port: 2222 })).json().result.data,
		).toEqual({ ok: true });
		expect(
			db
				.select()
				.from(knownHost)
				.all()
				.map((r) => r.host),
		).toEqual(["b.example"]);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.filter((r) => r.action.startsWith("known-host"))
				.map((r) => [r.action, r.target]),
		).toEqual([["known-host.removed", "a.example:2222"]]);
		expect(
			(await remove({ host: "a.example", port: 2222 })).json().error.data
				.neoCode,
		).toBe("NOT_FOUND");
	});

	test.each([
		{ host: "", port: 22 },
		{ host: "a b", port: 22 },
		{ host: "a\nb", port: 22 },
		{ host: "x".repeat(256), port: 22 },
		{ host: "a", port: 0 },
		{ host: "a", port: 65536 },
		{ host: "a", port: 1.5 },
	])("hostile input %j is refused", async (body) => {
		const { remove } = await setup();
		expect((await remove(body)).statusCode).toBe(400);
	});
});
