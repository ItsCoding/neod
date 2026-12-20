import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Lane AC: 0031 (activity_sample) and 0032 (activity_event). Both are written with IF NOT EXISTS, so running the SQL again on
// a database that has the tables (an upgrade that was interrupted, a restored copy) changes nothing and loses no row.
const read = (name: string) =>
	readFileSync(
		fileURLToPath(new URL(`../../drizzle/${name}.sql`, import.meta.url)),
		"utf8",
	);
const SAMPLE_SQL = read("0031_activity_sample");
const EVENT_SQL = read("0032_activity_event");

const columns = (db: ReturnType<typeof openDb>, table: string) =>
	db.$client
		.prepare(`select name from pragma_table_info('${table}')`)
		.pluck()
		.all();

describe("migration 0031_activity_sample", () => {
	test("creates the table with its columns and both indexes", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		expect(columns(db, "activity_sample")).toEqual([
			"ts",
			"tier",
			"kind",
			"key",
			"cpu_pct",
			"mem_bytes",
			"io_read_bps",
			"io_write_bps",
			"net_rx_bps",
			"net_tx_bps",
			"used_bytes",
			"total_bytes",
		]);
		const indexes = db.$client
			.prepare("select name from pragma_index_list('activity_sample')")
			.pluck()
			.all();
		expect(indexes).toEqual(
			expect.arrayContaining([
				"activity_sample_series_idx",
				"activity_sample_tier_ts_idx",
			]),
		);
		db.$client.close();
	});

	test("running it again keeps the rows", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		db.$client
			.prepare(
				"insert into activity_sample (ts, tier, kind, key, cpu_pct) values (1, 'm1', 'host', 'host', 12.5)",
			)
			.run();
		db.$client.exec(SAMPLE_SQL);
		const rows = db.$client
			.prepare(
				"select ts, tier, kind, key, cpu_pct, used_bytes from activity_sample",
			)
			.all();
		expect(rows).toEqual([
			{
				ts: 1,
				tier: "m1",
				kind: "host",
				key: "host",
				cpu_pct: 12.5,
				used_bytes: null,
			},
		]);
		db.$client.close();
	});
});

describe("migration 0032_activity_event", () => {
	test("creates the table; a dedupe key is unique, a missing one is not", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		expect(columns(db, "activity_event")).toEqual([
			"id",
			"ts",
			"kind",
			"severity",
			"title",
			"detail",
			"subject_kind",
			"subject_key",
			"source",
			"dedupe_key",
		]);
		const insert = db.$client.prepare(
			"insert into activity_event (ts, kind, title, source, dedupe_key) values (?, 'deploy', 't', 'stacks', ?)",
		);
		insert.run(1, "a");
		expect(() => insert.run(2, "a")).toThrow(/UNIQUE/);
		insert.run(3, null);
		insert.run(4, null);
		expect(
			db.$client.prepare("select count(*) from activity_event").pluck().get(),
		).toBe(3);
		db.$client.close();
	});

	test("running it again keeps the rows", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		db.$client
			.prepare(
				"insert into activity_event (ts, kind, title, source) values (5, 'vm', 'x', 'libvirt')",
			)
			.run();
		db.$client.exec(EVENT_SQL);
		expect(
			db.$client.prepare("select count(*) from activity_event").pluck().get(),
		).toBe(1);
		db.$client.close();
	});
});
