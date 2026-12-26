import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getTableColumns } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import {
	activityBoxMetric,
	activityBoxSample,
	processBoxMinute,
	processBoxRecorded,
} from "./schema.js";

// 0160: the history a second box's Activity is saved in. Written with IF NOT EXISTS, so running the SQL again on a database
// that has the tables changes nothing and loses no row. Its journal entry is newer than every one before it, or drizzle skips it.

const file = (path: string) =>
	readFileSync(
		fileURLToPath(new URL(`../../drizzle/${path}`, import.meta.url)),
		"utf8",
	);

const TABLES = [
	"activity_box_metric",
	"activity_box_sample",
	"process_box_minute",
	"process_box_recorded",
];

const names = (db: ReturnType<typeof openDb>, sql: string) =>
	db.$client.prepare(sql).pluck().all() as string[];
const columns = (db: ReturnType<typeof openDb>, table: string) =>
	names(db, `select name from pragma_table_info('${table}')`);

describe("migration 0160_activity_box", () => {
	test("creates the four tables; a box's rows have the columns of this server's rows and the box", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		expect(columns(db, "activity_box_sample")).toEqual([
			"box",
			...columns(db, "activity_sample"),
		]);
		expect(columns(db, "activity_box_metric")).toEqual([
			"box",
			...columns(db, "activity_metric"),
		]);
		expect(columns(db, "process_box_minute")).toEqual([
			"box",
			...columns(db, "process_minute"),
		]);
		expect(columns(db, "process_box_recorded")).toEqual([
			"box",
			...columns(db, "process_recorded").filter((c) => c !== "share_seconds"),
		]);
		db.$client.close();
	});

	test("the schema names the columns and indexes the migration made", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		for (const table of [
			activityBoxSample,
			activityBoxMetric,
			processBoxRecorded,
			processBoxMinute,
		]) {
			const config = getTableConfig(table);
			expect(columns(db, config.name)).toEqual(
				Object.values(getTableColumns(table)).map((c) => c.name),
			);
			const indexes = names(
				db,
				`select name from pragma_index_list('${config.name}') where name not like 'sqlite_%'`,
			);
			expect(indexes.sort()).toEqual(
				config.indexes.map((i) => i.config.name).sort(),
			);
		}
		db.$client.close();
	});

	test("running it again keeps the rows", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		db.$client.exec(`
			insert into activity_box_sample (box, ts, tier, kind, key) values ('box-00000001', 1, 'm1', 'host', 'host');
			insert into activity_box_metric (box, series, tier, at, value) values ('box-00000001', 's', 'm1', 1, 2);
			insert into process_box_recorded (box, minute, seconds) values ('box-00000001', 60000, 60);
			insert into process_box_minute (box, minute, app_kind, app, program, read_bytes, write_bytes)
				values ('box-00000001', 60000, 'host', 'host', 'p', 1, 2);
		`);
		db.$client.exec(file("0160_activity_box.sql"));
		db.$client.exec(file("0160_activity_box.sql"));
		for (const table of TABLES)
			expect(
				db.$client.prepare(`select count(*) from ${table}`).pluck().get(),
			).toBe(1);
		db.$client.close();
	});

	test("an upgrade of a database without them gets them", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		db.$client.exec(TABLES.map((t) => `drop table ${t};`).join(""));
		db.$client.exec(file("0160_activity_box.sql"));
		expect(
			names(
				db,
				"select name from sqlite_master where type = 'table' and name like '%\\_box\\_%' escape '\\' order by name",
			),
		).toEqual(TABLES);
		db.$client.close();
	});

	test("its journal entry is newer than every one before it", () => {
		const { entries } = JSON.parse(file("meta/_journal.json")) as {
			entries: { tag: string; when: number }[];
		};
		const mine = entries.find((e) => e.tag === "0160_activity_box");
		expect(mine).toBeDefined();
		for (const other of entries.slice(0, entries.indexOf(mine as never)))
			expect(mine?.when).toBeGreaterThan(other.when);
	});
});
