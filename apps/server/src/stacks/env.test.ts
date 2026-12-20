import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { sha256Hex } from "./compose-file.js";
import {
	inlineInput,
	type StackHarness,
	stackHarness,
} from "./test-support.js";

const COMPOSE = [
	"services:",
	"  app:",
	"    image: busybox:1.36",
	"    environment:",
	"      DB_PASSWORD: ${DB_PASSWORD:?set one}",
	"      MODE: ${MODE:-prod}",
	"      REGION: ${REGION}",
	"",
].join("\n");

let h: StackHarness;
beforeEach(async () => {
	h = stackHarness();
	await h.service.create(inlineInput("envy", { compose: COMPOSE }));
});
afterEach(async () => {
	await h.close();
});

const env = () => h.service.env;

describe("StackEnv", () => {
	test("list hides secrets and says where each variable comes from", async () => {
		env().set("envy", "REGION", "plain", "eu");
		env().set("envy", "DB_PASSWORD", "secret", "hunter2-value");
		const list = await env().list("envy");
		const password = list.vars.find((v) => v.key === "DB_PASSWORD");
		expect(password).toMatchObject({
			kind: "secret",
			value: null,
			origin: "neo",
			usedBy: ["app"],
		});
		expect(list.vars.find((v) => v.key === "REGION")).toMatchObject({
			kind: "plain",
			value: "eu",
			origin: "neo",
		});
		expect(JSON.stringify(list)).not.toContain("hunter2-value");
		// MODE has a default in the compose file and no value of its own.
		expect(list.vars.find((v) => v.key === "MODE")).toMatchObject({
			origin: "compose",
			value: null,
		});
	});

	test("missing and unused", async () => {
		env().set("envy", "STRAY", "plain", "x");
		const list = await env().list("envy");
		expect(list.missing).toEqual(["DB_PASSWORD", "REGION"]);
		expect(list.unused).toEqual(["STRAY"]);
		env().set("envy", "DB_PASSWORD", "secret", "pw");
		env().set("envy", "REGION", "plain", "eu");
		const after = await env().list("envy");
		expect(after.missing).toEqual([]);
	});

	test("a variable of the project's .env counts as defined, and a secret-looking one is hidden", async () => {
		const row = h.service.store.byName("envy");
		if (!row) throw new Error("no stack");
		writeFileSync(
			join(h.dirs.projects, "envy", ".env"),
			"REGION=us\nDB_PASSWORD=from-the-file\n",
		);
		const list = await env().list("envy");
		expect(list.missing).toEqual([]);
		const region = list.vars.find((v) => v.key === "REGION");
		expect(region).toMatchObject({ origin: "dotenv", value: "us" });
		const pw = list.vars.find((v) => v.key === "DB_PASSWORD");
		expect(pw).toMatchObject({ origin: "dotenv", kind: "secret", value: null });
		expect(JSON.stringify(list)).not.toContain("from-the-file");
	});

	test("neod wins over the project's .env and both are shown", async () => {
		writeFileSync(join(h.dirs.projects, "envy", ".env"), "REGION=us\n");
		env().set("envy", "REGION", "plain", "eu");
		const list = await env().list("envy");
		expect(
			list.vars.filter((v) => v.key === "REGION").map((v) => v.origin),
		).toEqual(["neo", "dotenv"]);
	});

	test("changing a variable's kind moves it between the table and the sealed store", () => {
		env().set("envy", "TOKEN_X", "secret", "s3cret");
		const row = h.service.store.byName("envy");
		expect(h.secrets.has(`stack/${row?.id}/env/TOKEN_X`)).toBe(true);
		env().set("envy", "TOKEN_X", "plain", "now-plain");
		expect(h.secrets.has(`stack/${row?.id}/env/TOKEN_X`)).toBe(false);
		expect(env().reveal("envy", "TOKEN_X")).toBe("now-plain");
		env().delete("envy", "TOKEN_X");
		expect(() => env().reveal("envy", "TOKEN_X")).toThrow(/not set/);
	});

	test("the plain table never holds a secret value", () => {
		env().set("envy", "API_TOKEN", "secret", "tok-123456");
		const rows = JSON.stringify(
			h.db.$client.prepare("select * from stack_env").all(),
		);
		expect(rows).not.toContain("tok-123456");
		const sealed = JSON.stringify(
			h.db.$client.prepare("select * from sealed_secret").all(),
		);
		expect(sealed).not.toContain("tok-123456");
	});

	test("a value Compose cannot carry is refused when it is set", () => {
		expect(() => env().set("envy", "A", "plain", "a\0b")).toThrow(/NUL/);
		expect(() => env().set("envy", "A B", "plain", "x")).toThrow(
			/not a valid variable name/,
		);
	});

	test("a secret without the secret key is UNAVAILABLE and nothing is stored", async () => {
		await h.close();
		h = stackHarness({ key: null });
		await h.service.create(inlineInput("nokey"));
		expect(() => h.service.env.set("nokey", "PASSWORD", "secret", "x")).toThrow(
			/secret key is not loaded/,
		);
		expect(
			h.db.$client.prepare("select count(*) from stack_env").pluck().get(),
		).toBe(0);
		h.service.env.set("nokey", "PLAIN", "plain", "fine");
	});

	test("import marks PASSWORD as secret and reports what it skipped", async () => {
		const result = env().import(
			"envy",
			"PLAIN_ONE=1\nDB_PASSWORD=pw\nbroken line\nAPI_TOKEN='t'\n",
			true,
		);
		expect(result).toMatchObject({ added: 3, updated: 0 });
		expect(result.skipped).toEqual([{ line: 3, reason: "not KEY=value" }]);
		const list = await env().list("envy");
		expect(list.vars.find((v) => v.key === "DB_PASSWORD")?.kind).toBe("secret");
		expect(list.vars.find((v) => v.key === "API_TOKEN")?.kind).toBe("secret");
		expect(list.vars.find((v) => v.key === "PLAIN_ONE")?.kind).toBe("plain");
		const again = env().import("envy", "PLAIN_ONE=2\n", true);
		expect(again).toMatchObject({ added: 0, updated: 1 });
		const noNames = env().import("envy", "OTHER_PASSWORD=x\n", false);
		expect(noNames.added).toBe(1);
		expect(
			(await env().list("envy")).vars.find((v) => v.key === "OTHER_PASSWORD")
				?.kind,
		).toBe("plain");
	});

	test("export leaves secrets out unless asked, and writes lines the reader gives back", () => {
		env().set("envy", "REGION", "plain", 'eu "west" $1');
		env().set("envy", "DB_PASSWORD", "secret", "pw");
		const without = env().export("envy", false);
		expect(without).not.toContain("pw");
		expect(without).toContain("# secrets not exported: DB_PASSWORD");
		const withSecrets = env().export("envy", true);
		expect(withSecrets).toContain('DB_PASSWORD="pw"');
		expect(withSecrets).toContain('REGION="eu \\"west\\" \\$1"');
	});

	test("dirty after a secret rotation, a plain change or a new key", () => {
		const row = h.service.store.byName("envy");
		if (!row) throw new Error("no stack");
		env().set("envy", "REGION", "plain", "eu");
		env().set("envy", "DB_PASSWORD", "secret", "one");
		// A deployed revision with this snapshot.
		const snap = env().snapshot("envy");
		h.service.store.insertRevision({
			stackId: row.id,
			rev: 1,
			at: h.now.value,
			trigger: "manual",
			message: "",
			commit: null,
			composeText: COMPOSE,
			composeSha256: sha256Hex(COMPOSE),
			envPlain: snap.plain,
			secretKeys: snap.secretKeys,
			overrideText: null,
			images: [],
			risks: [],
			riskKeys: [],
			lanAccess: false,
			result: "succeeded",
			durationMs: 1,
			note: null,
			jobId: null,
			filesCommit: null,
			filesChanged: null,
			filesNote: null,
		});
		h.service.store.update(row.id, { deployedRev: 1 }, h.now.value);
		const dirty = () => env().dirty(h.service.store.byName("envy") as never);
		expect(dirty()).toBe(false);
		h.now.value += 5000;
		env().set("envy", "DB_PASSWORD", "secret", "two");
		expect(dirty()).toBe(true);
	});

	test("dirty after a plain change and after a key is added", () => {
		const row = h.service.store.byName("envy");
		if (!row) throw new Error("no stack");
		env().set("envy", "REGION", "plain", "eu");
		const snap = env().snapshot("envy");
		h.service.store.insertRevision({
			stackId: row.id,
			rev: 1,
			at: h.now.value,
			trigger: "manual",
			message: "",
			commit: null,
			composeText: COMPOSE,
			composeSha256: sha256Hex(COMPOSE),
			envPlain: snap.plain,
			secretKeys: snap.secretKeys,
			overrideText: null,
			images: [],
			risks: [],
			riskKeys: [],
			lanAccess: false,
			result: "succeeded",
			durationMs: 1,
			note: null,
			jobId: null,
			filesCommit: null,
			filesChanged: null,
			filesNote: null,
		});
		h.service.store.update(row.id, { deployedRev: 1 }, h.now.value);
		const dirty = () => env().dirty(h.service.store.byName("envy") as never);
		expect(dirty()).toBe(false);
		env().set("envy", "REGION", "plain", "us");
		expect(dirty()).toBe(true);
		env().set("envy", "REGION", "plain", "eu");
		expect(dirty()).toBe(false);
		env().set("envy", "EXTRA", "plain", "1");
		expect(dirty()).toBe(true);
		env().delete("envy", "EXTRA");
		expect(dirty()).toBe(false);
	});

	test("materialise writes 0600 files in a 0700 folder and returns the secret values", () => {
		const row = h.service.store.byName("envy");
		if (!row) throw new Error("no stack");
		env().set("envy", "REGION", "plain", "eu");
		env().set("envy", "DB_PASSWORD", "secret", 'pa$$word "x"');
		const m = env().materialise(row);
		expect(statSync(m.stackEnv).mode & 0o777).toBe(0o600);
		expect(statSync(m.secretsEnv).mode & 0o777).toBe(0o600);
		expect(statSync(join(m.stackEnv, "..")).mode & 0o777).toBe(0o700);
		expect(readFileSync(m.stackEnv, "utf8")).toBe('REGION="eu"\n');
		expect(readFileSync(m.secretsEnv, "utf8")).toBe(
			'DB_PASSWORD="pa\\$\\$word \\"x\\""\n',
		);
		expect(m.secretValues).toEqual(['pa$$word "x"']);
		expect(readFileSync(m.stackEnv, "utf8")).not.toContain("pa$$word");
	});

	test("materialise can deploy a revision's plain snapshot instead of the current values", () => {
		const row = h.service.store.byName("envy");
		if (!row) throw new Error("no stack");
		env().set("envy", "REGION", "plain", "current");
		const m = env().materialise(row, { plain: { REGION: "old" } });
		expect(readFileSync(m.stackEnv, "utf8")).toBe('REGION="old"\n');
	});

	test("validate interpolates with the stack's variables (secrets included) and removes its copy", async () => {
		env().set("envy", "DB_PASSWORD", "secret", "pw");
		env().set("envy", "REGION", "plain", "eu");
		const check = await h.service.validate({ name: "envy", text: COMPOSE });
		expect(check.ok).toBe(true);
		expect(check.issues).toEqual([]);
		const { existsSync, readdirSync } = await import("node:fs");
		expect(existsSync(h.dirs.tmp) ? readdirSync(h.dirs.tmp) : []).toEqual([]);
	});

	test("without the variables validate reports the required one", async () => {
		const check = await h.service.validate({ name: "envy", text: COMPOSE });
		expect(check.ok).toBe(false);
		expect(check.issues[0]?.code).toBe("variable");
	});

	test("a stack created with variables stores them, and refuses all of them when one is bad", async () => {
		await h.service.create(
			inlineInput("withenv", {
				env: [
					{ key: "A", kind: "plain", value: "1" },
					{ key: "SECRET_B", kind: "secret", value: "2" },
				],
			}),
		);
		const list = await h.service.env.list("withenv");
		expect(list.vars.map((v) => v.key).sort()).toEqual(["A", "SECRET_B"]);
		await expect(
			h.service.create(
				inlineInput("badenv", {
					env: [
						{ key: "OK", kind: "plain", value: "1" },
						{ key: "BAD", kind: "plain", value: "a\0b" },
					],
				}),
			),
		).rejects.toThrow(/NUL/);
		expect(h.service.store.byName("badenv")).toBeNull();
		expect(mkdirSync(h.dirs.projects, { recursive: true })).toBeUndefined();
	});

	test("deleting a stack removes its secrets and variables", async () => {
		env().set("envy", "DB_PASSWORD", "secret", "pw");
		const row = h.service.store.byName("envy");
		await h.service.finalizeDelete("envy");
		expect(h.secrets.has(`stack/${row?.id}/env/DB_PASSWORD`)).toBe(false);
		expect(
			h.db.$client.prepare("select count(*) from stack_env").pluck().get(),
		).toBe(0);
	});
});
