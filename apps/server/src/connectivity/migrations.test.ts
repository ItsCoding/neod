import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";

const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const columns = (db: ReturnType<typeof openDb>, table: string): string[] =>
	db.$client
		.prepare(`select name from pragma_table_info('${table}')`)
		.pluck()
		.all() as string[];

describe("migrations 0034 to 0036: the connectivity monitor", () => {
	test("an existing database (before 0034, with data) upgrades, keeps its rows, and running again changes nothing", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-before-0034-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const journal = JSON.parse(
			readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
		) as { entries: { idx: number; tag: string }[] };
		const before = journal.entries.filter((e) => e.tag < "0034");
		mkdirSync(join(dir, "meta"));
		writeFileSync(
			join(dir, "meta", "_journal.json"),
			JSON.stringify({ ...journal, entries: before }),
		);
		for (const e of before)
			copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		migrate(db, { migrationsFolder: dir });
		expect(columns(db, "connectivity_target")).toEqual([]);
		db.$client
			.prepare(
				"insert into setting (key, value, updated_at) values ('keep', '1', 1)",
			)
			.run();

		runMigrations(db);
		runMigrations(db);

		expect(columns(db, "connectivity_target")).toEqual([
			"id",
			"position",
			"name",
			"kind",
			"target_group",
			"host",
			"port",
			"url",
			"expect_status",
			"query",
			"builtin",
			"interval_sec",
			"timeout_ms",
			"threshold",
			"enabled",
			"is_default",
			"created_at",
			"updated_at",
		]);
		expect(columns(db, "connectivity_result")).toEqual([
			"target_id",
			"bucket_ts",
			"ok",
			"fail",
			"lat_sum",
			"lat_max",
			"hist",
		]);
		expect(columns(db, "connectivity_outage")).toEqual([
			"id",
			"scope",
			"started_at",
			"ended_at",
			"targets",
			"note",
		]);
		expect(db.$client.prepare("select key from setting").pluck().all()).toEqual(
			// what was there, and the one row a later upgrade writes by itself (0094)
			["backup.keep-since", "keep"],
		);
	});

	test("a target name is unique, a bucket is one row per target, an outage may be open", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		const target = db.$client.prepare(
			"insert into connectivity_target (id, position, name, kind, target_group, created_at, updated_at) values (?, 0, ?, 'tcp', 'network', 1, 1)",
		);
		target.run("a", "NAS");
		expect(() => target.run("b", "NAS")).toThrow();
		const bucket = db.$client.prepare(
			"insert into connectivity_result (target_id, bucket_ts, hist) values (?, ?, '[]')",
		);
		bucket.run("a", 300_000);
		expect(() => bucket.run("a", 300_000)).toThrow();
		bucket.run("a", 600_000);
		db.$client
			.prepare(
				"insert into connectivity_outage (id, scope, started_at) values ('o', 'internet', 5)",
			)
			.run();
		expect(
			db.$client
				.prepare("select ended_at, targets, note from connectivity_outage")
				.get(),
		).toEqual({ ended_at: null, targets: "[]", note: null });
	});
});
