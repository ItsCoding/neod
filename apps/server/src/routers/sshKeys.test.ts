import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import { SshKeyInfo } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, sshKey } from "../db/schema.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(withDataKey = true) {
	const db = openDb(":memory:");
	runMigrations(db);
	const clock = { t: T0 };
	const auth = createAuth(db, { now: () => clock.t });
	const logs: string[] = [];
	const app = await createApp({
		db,
		auth,
		host: createHost({ NEO_HOST: "mock" }),
		...(withDataKey ? { dataKey: randomBytes(32) } : {}),
		clock: () => clock.t,
		logger: { stream: { write: (line: string) => void logs.push(line) } },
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
	return { app, db, logs, cookie, csrf, clock };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

const mutate = (c: Ctx, path: string, body: unknown) =>
	c.app.inject({
		method: "POST",
		url: `/trpc/${path}`,
		headers: {
			origin: ORIGIN,
			cookie: c.cookie,
			"x-neo-csrf": c.csrf,
			"content-type": "application/json",
		},
		payload: JSON.stringify(body),
	});

const query = (c: Ctx, path: string, input?: unknown) =>
	c.app.inject({
		method: "GET",
		url: `/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
		headers: { cookie: c.cookie },
	});

const data = (res: { json(): unknown }) =>
	(res.json() as { result: { data: unknown } }).result.data;
const neoCode = (res: { json(): unknown }) =>
	(res.json() as { error: { data: { neoCode?: string } } }).error.data.neoCode;
const badRequest = (res: { statusCode: number }) => res.statusCode === 400;

describe("sshKeys router", () => {
	test("generate, list, publicKey: values match the shared schema", async () => {
		const c = await setup();
		const generated = await mutate(c, "sshKeys.generate", {
			name: "laptop",
			comment: "me@laptop",
		});
		expect(generated.statusCode).toBe(200);
		const key = SshKeyInfo.parse(data(generated));
		expect(key).toMatchObject({
			name: "laptop",
			type: "ed25519",
			comment: "me@laptop",
			isDefault: true,
		});
		expect(
			SshKeyInfo.array().parse(data(await query(c, "sshKeys.list"))),
		).toEqual([key]);
		expect(data(await query(c, "sshKeys.publicKey", { name: "laptop" }))).toBe(
			key.publicKey,
		);
		expect(neoCode(await query(c, "sshKeys.publicKey", { name: "nope" }))).toBe(
			"NOT_FOUND",
		);
	});

	test("import, setDefault and delete, with the refusals", async () => {
		const c = await setup();
		await mutate(c, "sshKeys.generate", { name: "first" });
		const dir = mkdtempSync(join(tmpdir(), "neo-router-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		execFileSync("ssh-keygen", [
			"-q",
			"-t",
			"ecdsa",
			"-b",
			"256",
			"-N",
			"",
			"-C",
			"fx",
			"-f",
			join(dir, "k"),
		]);
		const privateKey = readFileSync(join(dir, "k"), "utf8");
		const imported = await mutate(c, "sshKeys.import", {
			name: "second",
			privateKey,
		});
		expect(SshKeyInfo.parse(data(imported))).toMatchObject({
			type: "ecdsa",
			isDefault: false,
		});

		expect(neoCode(await mutate(c, "sshKeys.delete", { name: "first" }))).toBe(
			"CONFLICT",
		);
		expect(
			data(await mutate(c, "sshKeys.setDefault", { name: "second" })),
		).toEqual({ ok: true });
		expect(data(await mutate(c, "sshKeys.delete", { name: "first" }))).toEqual({
			ok: true,
		});
		expect(neoCode(await mutate(c, "sshKeys.delete", { name: "second" }))).toBe(
			"CONFLICT",
		);
		expect(
			neoCode(
				await mutate(c, "sshKeys.import", { name: "bad", privateKey: "nope" }),
			),
		).toBe("INVALID");
		expect(
			neoCode(await mutate(c, "sshKeys.generate", { name: "second" })),
		).toBe("CONFLICT");
	});

	test.each([
		"../etc/passwd",
		"a b",
		"A",
		"-x",
		".x",
		"a/b",
		"a\nb",
		"$(id)",
		"`id`",
		"a;b",
		"é",
		"x".repeat(64),
		"",
	])("hostile name %j is refused for every procedure", async (name) => {
		const c = await setup();
		for (const path of [
			"sshKeys.generate",
			"sshKeys.import",
			"sshKeys.delete",
			"sshKeys.setDefault",
		]) {
			const res = await mutate(c, path, { name, privateKey: "x" });
			expect(badRequest(res), path).toBe(true);
		}
		expect(badRequest(await query(c, "sshKeys.publicKey", { name }))).toBe(
			true,
		);
		expect(c.db.select().from(sshKey).all()).toEqual([]);
	});

	test("a hostile comment is refused", async () => {
		const c = await setup();
		for (const comment of ["x\ny", "a b", "$(id)", "x".repeat(201)]) {
			expect(
				badRequest(await mutate(c, "sshKeys.generate", { name: "k", comment })),
				comment,
			).toBe(true);
		}
	});

	test("no private key, passphrase or sealed blob in any response, log line or audit row", async () => {
		const c = await setup();
		const passphrase = "very secret passphrase";
		const pair = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
		const locked = pair.export({
			format: "pem",
			type: "pkcs8",
			cipher: "aes-256-cbc",
			passphrase,
		}) as string;
		const plain = pair.export({ format: "pem", type: "pkcs8" }) as string;
		const bodyOf = (pem: string) => pem.replace(/-----[^-]+-----|\s/g, "");

		const responses = [
			await mutate(c, "sshKeys.generate", { name: "gen" }),
			await mutate(c, "sshKeys.import", {
				name: "imp",
				privateKey: locked,
				passphrase,
			}),
			await mutate(c, "sshKeys.import", {
				name: "wrong",
				privateKey: locked,
				passphrase: "wrong",
			}),
			await mutate(c, "sshKeys.import", { name: "none", privateKey: locked }),
			await query(c, "sshKeys.list"),
			await query(c, "sshKeys.publicKey", { name: "imp" }),
			await mutate(c, "sshKeys.setDefault", { name: "imp" }),
			await mutate(c, "sshKeys.delete", { name: "gen" }),
		];
		const sealed = c.db
			.select()
			.from(sshKey)
			.all()
			.map((row) => row.privateKeyEnc);
		const everything = [
			...responses.map((res) => res.body),
			...c.logs,
			JSON.stringify(c.db.select().from(audit).all()),
		].join("\n");
		expect(everything).not.toContain(passphrase);
		expect(everything).not.toContain(bodyOf(plain).slice(-60));
		expect(everything).not.toMatch(/PRIVATE KEY/);
		for (const blob of sealed) expect(everything).not.toContain(blob);
	});

	test("the vault answers UNAVAILABLE when the data key is not loaded", async () => {
		const c = await setup(false);
		expect(neoCode(await mutate(c, "sshKeys.generate", { name: "k" }))).toBe(
			"UNAVAILABLE",
		);
	});

	test("signed out: nothing is served", async () => {
		const c = await setup();
		const res = await (c.app as FastifyInstance).inject({
			url: "/trpc/sshKeys.list",
		});
		expect(res.statusCode).toBe(401);
	});
});

describe("sshKeys router: no fresh login", () => {
	test("setDefault and delete work hours after the sign-in", async () => {
		const c = await setup();
		await mutate(c, "sshKeys.generate", { name: "one" });
		await mutate(c, "sshKeys.generate", { name: "two" });
		c.clock.t += 13 * 3_600_000;
		expect(
			(await mutate(c, "sshKeys.setDefault", { name: "two" })).statusCode,
		).toBe(200);
		expect(
			(await mutate(c, "sshKeys.delete", { name: "one" })).statusCode,
		).toBe(200);
	});
});
