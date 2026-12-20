import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { takeDump, takeDumps } from "./dump.js";
import { MYSQL_DUMP_SCRIPT, POSTGRES_DUMP_SCRIPT, shArgv } from "./scripts.js";
import type { DumpExecOptions, DumpTransport } from "./transport.js";

let dir = "";
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "neo-dump-test-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

const signal = () => new AbortController().signal;

/** A transport whose containers answer from a table: `container -> { out, err, code }` (or a thrown error). */
function fake(
	answers: Record<
		string,
		{ out?: string; err?: string; code?: number | null; throws?: string }
	>,
) {
	const calls: { container: string; argv: string[] }[] = [];
	const transport: DumpTransport = {
		async exec(container, argv, options: DumpExecOptions) {
			calls.push({ container, argv });
			const answer = answers[container];
			if (!answer) throw new Error("no such container");
			if (answer.throws) throw new Error(answer.throws);
			if (answer.out !== undefined) options.stdout?.write(answer.out);
			return {
				code: "code" in answer ? (answer.code ?? null) : 0,
				stderr: answer.err ?? "",
			};
		},
	};
	return { transport, calls };
}

const PG = {
	service: "db",
	container: "aaaaaaaaaaaa",
	engine: "postgres",
} as const;

describe("takeDump", () => {
	test("streams the output through gzip into a private file named after the service", async () => {
		const { transport, calls } = fake({
			aaaaaaaaaaaa: { out: "-- PostgreSQL database cluster dump\nSELECT 1;\n" },
		});
		const result = await takeDump(transport, PG, dir, signal());
		expect(result.service).toBe("db");
		const file = join(dir, "db.sql.gz");
		expect(gunzipSync(await readFile(file)).toString()).toBe(
			"-- PostgreSQL database cluster dump\nSELECT 1;\n",
		);
		expect((await stat(file)).size).toBe(result.bytes);
		expect((await stat(file)).mode & 0o777).toBe(0o600);
		expect(calls).toEqual([
			{ container: "aaaaaaaaaaaa", argv: shArgv(POSTGRES_DUMP_SCRIPT) },
		]);
	});

	test("keeps every byte when the command returns while its output is still queued (a real docker exec does)", async () => {
		// random bytes do not compress: the compressor and the file are slower than the writer, so the sink still holds data when exec returns
		const parts = Array.from({ length: 64 }, () => randomBytes(64 * 1024));
		const transport: DumpTransport = {
			async exec(_container, _argv, options: DumpExecOptions) {
				for (const part of parts) options.stdout?.write(part);
				return { code: 0, stderr: "" };
			},
		};
		await takeDump(transport, PG, dir, signal());
		const unpacked = gunzipSync(await readFile(join(dir, "db.sql.gz")));
		expect(unpacked.length).toBe(64 * 64 * 1024);
		expect(unpacked.equals(Buffer.concat(parts))).toBe(true);
	});

	test("MySQL and MariaDB use the one fixed script", async () => {
		const { transport, calls } = fake({
			bbbbbbbbbbbb: { out: "-- MariaDB dump\n" },
		});
		await takeDump(
			transport,
			{ service: "sql", container: "bbbbbbbbbbbb", engine: "mariadb" },
			dir,
			signal(),
		);
		expect(calls[0]?.argv).toEqual(shArgv(MYSQL_DUMP_SCRIPT));
	});

	test("a command that fails: the sentence names the service and the command's own words, no file stays", async () => {
		const { transport } = fake({
			aaaaaaaaaaaa: {
				out: "partial",
				err: "pg_dumpall: error: connection failed\npg_dumpall: error: password authentication failed\n",
				code: 1,
			},
		});
		await expect(takeDump(transport, PG, dir, signal())).rejects.toThrow(
			"The dump of db failed: pg_dumpall: error: connection failed; pg_dumpall: error: password authentication failed",
		);
		expect(await readdir(dir)).toEqual([]);
	});

	test("a failure without a message says the exit code", async () => {
		const { transport } = fake({ aaaaaaaaaaaa: { out: "x", code: 7 } });
		await expect(takeDump(transport, PG, dir, signal())).rejects.toThrow(
			"The dump of db failed: the command stopped with code 7",
		);
	});

	test("a dump with no output at all is a failure, not an empty backup", async () => {
		const { transport } = fake({ aaaaaaaaaaaa: { out: "" } });
		await expect(takeDump(transport, PG, dir, signal())).rejects.toThrow(
			"The dump of db failed: the database printed nothing",
		);
		expect(await readdir(dir)).toEqual([]);
	});

	test("a container that cannot be reached", async () => {
		const { transport } = fake({
			aaaaaaaaaaaa: { throws: "the container is not running" },
		});
		await expect(takeDump(transport, PG, dir, signal())).rejects.toThrow(
			"The dump of db failed: the container is not running",
		);
	});

	test("a stopped call says so", async () => {
		const { transport } = fake({ aaaaaaaaaaaa: { out: "x", code: null } });
		await expect(takeDump(transport, PG, dir, signal())).rejects.toThrow(
			"The dump of db failed: it was stopped",
		);
	});

	test("the sentence is one short line, free of control characters", async () => {
		const { transport } = fake({
			aaaaaaaaaaaa: { err: `bad\u0007 ${"x".repeat(600)}\n`, code: 1 },
		});
		const error = await takeDump(transport, PG, dir, signal()).then(
			() => null,
			(e: Error) => e,
		);
		expect(error?.message.length).toBeLessThan(400);
		// biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the test
		expect(error?.message).not.toMatch(/[\u0000-\u001f]/);
	});

	test("a service name that could leave the folder is refused before anything runs", async () => {
		const { transport, calls } = fake({ aaaaaaaaaaaa: { out: "x" } });
		await expect(
			takeDump(transport, { ...PG, service: "../x" }, dir, signal()),
		).rejects.toThrow();
		expect(calls).toHaveLength(0);
	});
});

describe("takeDump limits", () => {
	const noise = () => randomBytes(200_000);

	test("stops at the free-space budget, tells so and leaves no file", async () => {
		let aborted = false;
		const transport: DumpTransport = {
			async exec(_c, _a, options: DumpExecOptions) {
				options.signal?.addEventListener("abort", () => {
					aborted = true;
				});
				for (let i = 0; i < 10; i++) options.stdout?.write(noise());
				return { code: options.signal?.aborted ? null : 0, stderr: "" };
			},
		};
		await expect(
			takeDump(transport, PG, dir, signal(), { budget: 5_000 }),
		).rejects.toThrow(/The dump of db failed: .*free disk space/);
		expect(await readdir(dir)).toEqual([]);
		expect(aborted).toBe(true);
	});

	test("a dump that fits the budget is taken", async () => {
		const { transport } = fake({ aaaaaaaaaaaa: { out: "SELECT 1;\n" } });
		const done = await takeDump(transport, PG, dir, signal(), {
			budget: 1_000_000,
		});
		expect(done.bytes).toBeGreaterThan(0);
	});

	test("a dump that runs past its time limit is stopped and says so", async () => {
		const transport: DumpTransport = {
			exec(_c, _a, options: DumpExecOptions) {
				return new Promise((resolve) => {
					options.stdout?.write("x");
					options.signal?.addEventListener("abort", () =>
						resolve({ code: null, stderr: "" }),
					);
				});
			},
		};
		await expect(
			takeDump(transport, PG, dir, signal(), { timeoutMs: 30 }),
		).rejects.toThrow(/The dump of db failed: .*time limit/);
		expect(await readdir(dir)).toEqual([]);
	});

	test("a stop from the caller is still just a stop", async () => {
		const stop = new AbortController();
		const transport: DumpTransport = {
			exec(_c, _a, options: DumpExecOptions) {
				return new Promise((resolve) => {
					options.stdout?.write("x");
					options.signal?.addEventListener("abort", () =>
						resolve({ code: null, stderr: "" }),
					);
					setTimeout(() => stop.abort(), 10);
				});
			},
		};
		await expect(
			takeDump(transport, PG, dir, stop.signal, { timeoutMs: 60_000 }),
		).rejects.toThrow("The dump of db failed: it was stopped");
	});

	test("the budget is shared by the dumps of one run", async () => {
		const transport: DumpTransport = {
			async exec(_c, _a, options: DumpExecOptions) {
				options.stdout?.write(noise());
				return { code: options.signal?.aborted ? null : 0, stderr: "" };
			},
		};
		const targets = [
			{ ...PG, service: "one" },
			{ ...PG, service: "two" },
		];
		const out = await takeDumps(transport, targets, dir, signal(), () => {}, {
			budget: 250_000,
		});
		expect(out.done.map((d) => d.service)).toEqual(["one"]);
		expect(out.failed.map((f) => f.service)).toEqual(["two"]);
	});
});

describe("takeDumps", () => {
	test("goes on after a failed dump and reports each", async () => {
		const { transport } = fake({
			aaaaaaaaaaaa: { err: "boom\n", code: 1 },
			bbbbbbbbbbbb: { out: "-- MariaDB dump\nSELECT 2;\n" },
		});
		const logs: string[] = [];
		const out = await takeDumps(
			transport,
			[PG, { service: "sql", container: "bbbbbbbbbbbb", engine: "mariadb" }],
			dir,
			signal(),
			(line) => logs.push(line),
		);
		expect(out.done.map((d) => d.service)).toEqual(["sql"]);
		expect(out.done[0]?.bytes).toBeGreaterThan(0);
		expect(out.failed).toEqual([
			{ service: "db", message: "The dump of db failed: boom" },
		]);
		expect(await readdir(dir)).toEqual(["sql.sql.gz"]);
		expect(logs.join("\n")).toContain("db");
	});

	test("a stop between two dumps ends the rest", async () => {
		const controller = new AbortController();
		const { transport } = fake({
			aaaaaaaaaaaa: { out: "x" },
			bbbbbbbbbbbb: { out: "y" },
		});
		controller.abort();
		const out = await takeDumps(
			transport,
			[PG, { service: "sql", container: "bbbbbbbbbbbb", engine: "mysql" }],
			dir,
			controller.signal,
			() => {},
		);
		expect(out.done).toEqual([]);
		expect(out.failed.map((f) => f.service)).toEqual(["db", "sql"]);
	});
});
