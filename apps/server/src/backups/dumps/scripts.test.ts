import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	dumpScript,
	ENV_KEYS_SCRIPT,
	loadScript,
	MYSQL_DUMP_SCRIPT,
	MYSQL_LOAD_SCRIPT,
	POSTGRES_DUMP_SCRIPT,
	POSTGRES_LOAD_SCRIPT,
} from "./scripts.js";

// The scripts run for real with `sh`, against fake database programs that write down what they were given: the argument list
// and the environment. What the container's environment holds must reach the program only as its own environment variable.

let bin = "";
let log = "";
beforeEach(async () => {
	bin = await mkdtemp(join(tmpdir(), "neo-scripts-test-"));
	log = join(bin, "seen.txt");
});
afterEach(async () => {
	await rm(bin, { recursive: true, force: true });
});

const fakeProgram = async (name: string, body = "") => {
	await writeFile(
		join(bin, name),
		`#!/bin/sh\n{ echo "ARGV $*"; echo "PGPASSWORD=\${PGPASSWORD:-}"; echo "MYSQL_PWD=\${MYSQL_PWD:-}"; } >> "${log}"\n${body}\n`,
	);
	await chmod(join(bin, name), 0o755);
};

const run = (script: string, env: Record<string, string>, input = "") =>
	spawnSync("sh", ["-c", script], {
		env: { PATH: `${bin}:/usr/bin:/bin`, ...env },
		input,
		encoding: "utf8",
	});

const SECRET = "s3cr3t-Pa55word!";

describe("the dump scripts", () => {
	test("Postgres: the user comes from the container, the password only as PGPASSWORD", async () => {
		await fakeProgram("pg_dumpall", "echo 'SELECT 1;'");
		const done = run(POSTGRES_DUMP_SCRIPT, {
			POSTGRES_USER: "app",
			POSTGRES_PASSWORD: SECRET,
		});
		expect(done.status).toBe(0);
		expect(done.stdout).toBe("SELECT 1;\n");
		const seen = await readFile(log, "utf8");
		expect(seen).toContain("ARGV --clean --if-exists -U app");
		expect(seen).toContain(`PGPASSWORD=${SECRET}`);
		expect(
			seen.split("\n").filter((l) => l.startsWith("ARGV"))[0],
		).not.toContain(SECRET);
	});

	test("Postgres: no user set means postgres, and no password is not an error", async () => {
		await fakeProgram("pg_dumpall");
		run(POSTGRES_DUMP_SCRIPT, {});
		expect(await readFile(log, "utf8")).toContain("-U postgres");
	});

	test("Postgres: a password file is read inside the container", async () => {
		await fakeProgram("pg_dumpall");
		const file = join(bin, "pw");
		await writeFile(file, `${SECRET}\n`);
		run(POSTGRES_DUMP_SCRIPT, { POSTGRES_PASSWORD_FILE: file });
		const seen = await readFile(log, "utf8");
		expect(seen).toContain(`PGPASSWORD=${SECRET}`);
		expect(
			seen.split("\n").filter((l) => l.startsWith("ARGV"))[0],
		).not.toContain(SECRET);
	});

	test("the exit code of the dump program is the script's", async () => {
		await fakeProgram("pg_dumpall", "exit 3");
		expect(run(POSTGRES_DUMP_SCRIPT, {}).status).toBe(3);
	});

	test("MariaDB: mariadb-dump with the fixed flags, the password only as MYSQL_PWD", async () => {
		await fakeProgram("mariadb-dump", "echo '-- dump'");
		const done = run(MYSQL_DUMP_SCRIPT, { MARIADB_ROOT_PASSWORD: SECRET });
		expect(done.status).toBe(0);
		const seen = await readFile(log, "utf8");
		expect(seen).toContain(
			"ARGV -u root --all-databases --single-transaction --routines --events",
		);
		expect(seen).toContain(`MYSQL_PWD=${SECRET}`);
		expect(
			seen.split("\n").filter((l) => l.startsWith("ARGV"))[0],
		).not.toContain(SECRET);
	});

	test("MySQL: falls back to mysqldump and MYSQL_ROOT_PASSWORD; the MariaDB name wins when both are set", async () => {
		await fakeProgram("mysqldump");
		run(MYSQL_DUMP_SCRIPT, {
			MYSQL_ROOT_PASSWORD: "from-mysql",
			MARIADB_ROOT_PASSWORD: "from-mariadb",
		});
		expect(await readFile(log, "utf8")).toContain("MYSQL_PWD=from-mariadb");
	});

	test("MySQL: a root password file is read inside the container", async () => {
		await fakeProgram("mysqldump");
		const file = join(bin, "pw");
		await writeFile(file, SECRET);
		run(MYSQL_DUMP_SCRIPT, { MYSQL_ROOT_PASSWORD_FILE: file });
		expect(await readFile(log, "utf8")).toContain(`MYSQL_PWD=${SECRET}`);
	});

	test("the dump scripts are constants without a placeholder for a value", () => {
		for (const script of [
			POSTGRES_DUMP_SCRIPT,
			MYSQL_DUMP_SCRIPT,
			POSTGRES_LOAD_SCRIPT,
			MYSQL_LOAD_SCRIPT,
			ENV_KEYS_SCRIPT,
		]) {
			expect(script).not.toMatch(/\$\{[A-Z_]*\}/);
			expect(script).not.toMatch(/\bpassword\b\s*=\s*['"]?[A-Za-z0-9]/i);
		}
		expect(dumpScript("postgres")).toBe(POSTGRES_DUMP_SCRIPT);
		expect(dumpScript("mysql")).toBe(MYSQL_DUMP_SCRIPT);
		expect(dumpScript("mariadb")).toBe(MYSQL_DUMP_SCRIPT);
		expect(loadScript("postgres")).toBe(POSTGRES_LOAD_SCRIPT);
		expect(loadScript("mariadb")).toBe(MYSQL_LOAD_SCRIPT);
	});
});

describe("the load scripts", () => {
	test("Postgres: waits for the server, then pipes the input into psql, the password only as PGPASSWORD", async () => {
		await fakeProgram("pg_isready");
		await fakeProgram(
			"psql",
			"cat >> " + JSON.stringify(join(bin, "input.txt")),
		);
		const done = run(
			POSTGRES_LOAD_SCRIPT,
			{ POSTGRES_USER: "app", POSTGRES_PASSWORD: SECRET },
			"DROP DATABASE IF EXISTS x;\n",
		);
		expect(done.status).toBe(0);
		expect(await readFile(join(bin, "input.txt"), "utf8")).toBe(
			"DROP DATABASE IF EXISTS x;\n",
		);
		const seen = await readFile(log, "utf8");
		expect(seen).toContain("ARGV -X -q -v ON_ERROR_STOP=1 -U app -d postgres");
		expect(seen).toContain(`PGPASSWORD=${SECRET}`);
		for (const line of seen.split("\n").filter((l) => l.startsWith("ARGV")))
			expect(line).not.toContain(SECRET);
	});

	test("Postgres: stops at the first error, and only the statements about the loading role are left out of the input", async () => {
		await fakeProgram("pg_isready");
		await fakeProgram(
			"psql",
			"cat >> " + JSON.stringify(join(bin, "input.txt")),
		);
		const input = [
			"DROP DATABASE IF EXISTS app;",
			"DROP ROLE IF EXISTS app;",
			"DROP ROLE IF EXISTS appx;",
			"DROP ROLE IF EXISTS other;",
			"CREATE ROLE app;",
			"CREATE ROLE other;",
			"ALTER ROLE app WITH SUPERUSER INHERIT;",
			"INSERT INTO t VALUES ('CREATE ROLE app;');",
			"",
		].join("\n");
		const done = run(POSTGRES_LOAD_SCRIPT, { POSTGRES_USER: "app" }, input);
		expect(done.status).toBe(0);
		expect(
			(await readFile(join(bin, "input.txt"), "utf8")).split("\n"),
		).toEqual([
			"DROP DATABASE IF EXISTS app;",
			"DROP ROLE IF EXISTS appx;",
			"DROP ROLE IF EXISTS other;",
			"CREATE ROLE other;",
			"ALTER ROLE app WITH SUPERUSER INHERIT;",
			"INSERT INTO t VALUES ('CREATE ROLE app;');",
			"",
		]);
	});

	test("Postgres: a role name that needs quotes is left out the same way", async () => {
		await fakeProgram("pg_isready");
		await fakeProgram(
			"psql",
			"cat >> " + JSON.stringify(join(bin, "input.txt")),
		);
		run(
			POSTGRES_LOAD_SCRIPT,
			{ POSTGRES_USER: "my-user" },
			'DROP ROLE IF EXISTS "my-user";\nCREATE ROLE "my-user";\nCREATE ROLE b;\n',
		);
		expect(await readFile(join(bin, "input.txt"), "utf8")).toBe(
			"CREATE ROLE b;\n",
		);
	});

	test("Postgres: psql's own failure is the script's, and a user name it cannot filter for is refused before anything is sent", async () => {
		await fakeProgram("pg_isready");
		await fakeProgram("psql", "cat > /dev/null; exit 3");
		expect(
			run(POSTGRES_LOAD_SCRIPT, { POSTGRES_USER: "app" }, "x;\n").status,
		).toBe(3);
		await rm(log, { force: true });
		const refused = run(
			POSTGRES_LOAD_SCRIPT,
			{ POSTGRES_USER: "a/b;c" },
			"x;\n",
		);
		expect(refused.status).not.toBe(0);
		expect(refused.stderr).toMatch(/user name/);
		expect(await readFile(log, "utf8").catch(() => "")).not.toContain(
			"ARGV -X",
		);
	});

	test("MariaDB: the client is not told to go on after an error", () => {
		expect(MYSQL_LOAD_SCRIPT).not.toMatch(/--force|\s-f\b/);
	});

	test("MariaDB: the client is mariadb, the password only as MYSQL_PWD", async () => {
		await fakeProgram("mariadb-admin");
		await fakeProgram("mariadb", "cat > /dev/null");
		const done = run(MYSQL_LOAD_SCRIPT, { MARIADB_ROOT_PASSWORD: SECRET }, "x");
		expect(done.status).toBe(0);
		const seen = await readFile(log, "utf8");
		expect(seen).toContain("ARGV -u root ping");
		expect(seen).toContain(`MYSQL_PWD=${SECRET}`);
		for (const line of seen.split("\n").filter((l) => l.startsWith("ARGV")))
			expect(line).not.toContain(SECRET);
	});
});

describe("the environment script", () => {
	test("prints the names of the variables and never a value", () => {
		const done = run(ENV_KEYS_SCRIPT, {
			POSTGRES_PASSWORD: SECRET,
			TOKEN: "abc=def",
			MULTI: "line one\nLINE_TWO=hidden",
		});
		expect(done.status).toBe(0);
		const names = done.stdout.split("\n");
		expect(names).toContain("POSTGRES_PASSWORD");
		expect(names).toContain("TOKEN");
		expect(done.stdout).not.toContain(SECRET);
		expect(done.stdout).not.toContain("abc");
		expect(done.stdout).not.toContain("hidden");
		expect(done.stdout).not.toContain("=");
	});
});
