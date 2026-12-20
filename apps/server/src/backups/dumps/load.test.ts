import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { dumpEngineOf, loadDump } from "./load.js";
import {
	MYSQL_AFTER_LOAD,
	MYSQL_LOAD_SCRIPT,
	POSTGRES_LOAD_SCRIPT,
	shArgv,
} from "./scripts.js";
import type { DumpExecOptions, DumpTransport } from "./transport.js";

let dir = "";
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "neo-load-test-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

const PG_DUMP =
	"--\n-- PostgreSQL database cluster dump\n--\nDROP DATABASE IF EXISTS a;\n";
const MARIA_DUMP =
	"-- MariaDB dump 10.19  Distrib 11.4\nCREATE TABLE t (a int);\n";

async function dumpFile(content: string): Promise<string> {
	const file = join(dir, "db.sql.gz");
	await writeFile(file, gzipSync(content), { mode: 0o600 });
	return file;
}

function fake(answer: { code?: number | null; err?: string; throws?: string }) {
	const calls: { container: string; argv: string[]; stdin: string }[] = [];
	const transport: DumpTransport = {
		async exec(container, argv, options: DumpExecOptions) {
			if (answer.throws) throw new Error(answer.throws);
			const stdin = options.stdin ? await text(options.stdin) : "";
			calls.push({ container, argv, stdin });
			return {
				code: "code" in answer ? (answer.code ?? null) : 0,
				stderr: answer.err ?? "",
			};
		},
	};
	return { transport, calls };
}

const signal = () => new AbortController().signal;

describe("dumpEngineOf", () => {
	test("tells the family from the first lines", () => {
		expect(dumpEngineOf(PG_DUMP)).toBe("postgres");
		expect(dumpEngineOf(MARIA_DUMP)).toBe("mysql");
		expect(dumpEngineOf("-- MySQL dump 10.13\n")).toBe("mysql");
		expect(dumpEngineOf("SELECT 1;")).toBeNull();
	});
});

describe("loadDump", () => {
	test("pipes the unpacked dump into the fixed load script of the container", async () => {
		const { transport, calls } = fake({});
		const done = await loadDump(
			transport,
			{ service: "db", container: "aaaaaaaaaaaa", engine: "postgres" },
			await dumpFile(PG_DUMP),
			signal(),
		);
		expect(calls).toEqual([
			{
				container: "aaaaaaaaaaaa",
				argv: shArgv(POSTGRES_LOAD_SCRIPT),
				stdin: PG_DUMP,
			},
		]);
		expect(done.messages).toBe(0);
	});

	test("MySQL and MariaDB get a flush of the privileges after the dump", async () => {
		const { transport, calls } = fake({});
		await loadDump(
			transport,
			{ service: "sql", container: "bbbbbbbbbbbb", engine: "mariadb" },
			await dumpFile(MARIA_DUMP),
			signal(),
		);
		expect(calls[0]?.argv).toEqual(shArgv(MYSQL_LOAD_SCRIPT));
		expect(calls[0]?.stdin).toBe(`${MARIA_DUMP}${MYSQL_AFTER_LOAD}`);
	});

	test("notices are fine; an error that the client let through (exit 0) is a failed load, not a loaded one", async () => {
		const ok = fake({ err: "NOTICE:  table x does not exist, skipping\n" });
		await expect(
			loadDump(
				ok.transport,
				{ service: "db", container: "aaaaaaaaaaaa", engine: "postgres" },
				await dumpFile(PG_DUMP),
				signal(),
			),
		).resolves.toEqual({ messages: 0 });
		const bad = fake({
			err: 'psql:<stdin>:12: ERROR:  extension "vector" is not available\n',
		});
		await expect(
			loadDump(
				bad.transport,
				{ service: "db", container: "aaaaaaaaaaaa", engine: "postgres" },
				await dumpFile(PG_DUMP),
				signal(),
			),
		).rejects.toThrow(
			/Loading the dump into db failed:.*vector.*not available/,
		);
	});

	test("a database that cannot be dropped because it is in use fails with a message that says so", async () => {
		const { transport } = fake({
			code: 3,
			err: 'psql:<stdin>:40: ERROR:  database "app" is being accessed by other users\nDETAIL:  There is 1 other session using the database.\n',
		});
		const failed = loadDump(
			transport,
			{ service: "db", container: "aaaaaaaaaaaa", engine: "postgres" },
			await dumpFile(PG_DUMP),
			signal(),
		);
		await expect(failed).rejects.toThrow(/Loading the dump into db failed/);
		await expect(failed).rejects.toThrow(/open connections|still connected/);
		await expect(failed).rejects.toThrow(/may hold part of the dump/);
	});

	test("MySQL and MariaDB: an error is a failed load", async () => {
		const { transport } = fake({
			code: 1,
			err: "ERROR 1050 (42S01) at line 3: Table 't' already exists\n",
		});
		await expect(
			loadDump(
				transport,
				{ service: "sql", container: "bbbbbbbbbbbb", engine: "mariadb" },
				await dumpFile(MARIA_DUMP),
				signal(),
			),
		).rejects.toThrow(/already exists/);
		const quiet = fake({
			err: "ERROR 1062 (23000) at line 9: Duplicate entry\n",
		});
		await expect(
			loadDump(
				quiet.transport,
				{ service: "sql", container: "bbbbbbbbbbbb", engine: "mariadb" },
				await dumpFile(MARIA_DUMP),
				signal(),
			),
		).rejects.toThrow(/Duplicate entry/);
	});

	test("a dump of another engine is refused before anything is sent", async () => {
		const { transport, calls } = fake({});
		await expect(
			loadDump(
				transport,
				{ service: "db", container: "aaaaaaaaaaaa", engine: "postgres" },
				await dumpFile(MARIA_DUMP),
				signal(),
			),
		).rejects.toThrow("is a MySQL or MariaDB dump, but db is Postgres");
		await expect(
			loadDump(
				transport,
				{ service: "sql", container: "bbbbbbbbbbbb", engine: "mysql" },
				await dumpFile(PG_DUMP),
				signal(),
			),
		).rejects.toThrow("is a Postgres dump, but sql is MySQL or MariaDB");
		expect(calls).toHaveLength(0);
	});

	test("a file that is not one of neod's dumps is refused", async () => {
		const { transport, calls } = fake({});
		await expect(
			loadDump(
				transport,
				{ service: "db", container: "aaaaaaaaaaaa", engine: "postgres" },
				await dumpFile("DROP DATABASE everything;\n"),
				signal(),
			),
		).rejects.toThrow("not a database dump");
		expect(calls).toHaveLength(0);
	});

	test("a damaged file is refused", async () => {
		const { transport } = fake({});
		const file = join(dir, "db.sql.gz");
		await writeFile(file, "this is not gzip");
		await expect(
			loadDump(
				transport,
				{ service: "db", container: "aaaaaaaaaaaa", engine: "postgres" },
				file,
				signal(),
			),
		).rejects.toThrow("damaged");
	});

	test("a failing client: the sentence names the service and the client's own words", async () => {
		const { transport } = fake({
			code: 1,
			err: "ERROR 1064 (42000): bad syntax\n",
		});
		await expect(
			loadDump(
				transport,
				{ service: "sql", container: "bbbbbbbbbbbb", engine: "mysql" },
				await dumpFile(MARIA_DUMP),
				signal(),
			),
		).rejects.toThrow(
			"Loading the dump into sql failed: ERROR 1064 (42000): bad syntax",
		);
	});

	test("a container that cannot be reached", async () => {
		const { transport } = fake({ throws: "the container is not running" });
		await expect(
			loadDump(
				transport,
				{ service: "db", container: "aaaaaaaaaaaa", engine: "postgres" },
				await dumpFile(PG_DUMP),
				signal(),
			),
		).rejects.toThrow(
			"Loading the dump into db failed: the container is not running",
		);
	});
});
