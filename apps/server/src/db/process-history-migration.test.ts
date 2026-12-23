import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0091: the history of the process overview, three new tables. 0085 to 0090 are claimed by other branches. drizzle
// runs only entries whose `when` is greater than the last one a database has run, so this one's lies above all of them. That
// `when` rises over the whole journal is tested in db.test.ts ("migration journal").
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const TAG = "0091_process_history";
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const fresh = () => {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	return db;
};

const columns = (db: ReturnType<typeof openDb>, table: string) =>
	db.$client
		.prepare(`select name from pragma_table_info('${table}') order by cid`)
		.pluck()
		.all();

describe(`migration ${TAG}`, () => {
	test("is in the journal with a `when` above every earlier one and above the numbers other branches claim", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === TAG);
		expect(at).toBeGreaterThan(0);
		const when = entries[at]?.when ?? 0;
		for (const earlier of entries.slice(0, at))
			expect(when).toBeGreaterThan(earlier.when);
		// 0090 would be 1793500090000 by the numbering of this journal
		expect(when).toBeGreaterThan(1793500090000);
		expect(entries[at]?.idx).toBe(at);
	});

	test("adds the three tables, empty", () => {
		const db = fresh();
		expect(columns(db, "process_recorded")).toEqual([
			"minute",
			"seconds",
			"share_seconds",
			"process_seconds",
			"processes_partial",
			"disk_bytes",
		]);
		expect(columns(db, "share_minute")).toEqual([
			"minute",
			"share",
			"read_bytes",
			"write_bytes",
			"data_ops",
			"list_ops",
			"check_ops",
			"neod_checks",
			"named",
			"partial",
		]);
		expect(columns(db, "process_minute")).toEqual([
			"minute",
			"app_kind",
			"app",
			"service",
			"program",
			"processes",
			"command",
			"read_bytes",
			"write_bytes",
			"net_rx_bytes",
			"net_tx_bytes",
			"cpu_ms",
			"nas",
		]);
		expect(
			db.$client
				.prepare(
					"select name from sqlite_master where type = 'index' and tbl_name = 'process_minute'",
				)
				.pluck()
				.all(),
		).toContain("process_minute_minute");
		for (const table of ["process_recorded", "share_minute", "process_minute"])
			expect(
				db.$client.prepare(`select count(*) from ${table}`).pluck().get(),
			).toBe(0);
	});

	test("a minute is one row, and a share is once in a minute", () => {
		const db = fresh();
		const minute = db.$client.prepare(
			"insert into process_recorded (minute, seconds) values (?, 60)",
		);
		minute.run(60_000);
		expect(() => minute.run(60_000)).toThrow();
		const share = db.$client.prepare(
			"insert into share_minute (minute, share, read_bytes, write_bytes, data_ops, list_ops, check_ops, named) values (?, ?, 0, 0, 0, 0, 1, 'nobody')",
		);
		share.run(60_000, "photos");
		share.run(60_000, "media");
		share.run(120_000, "photos");
		expect(() => share.run(60_000, "photos")).toThrow();
	});

	test("its statements run a second time without harm", () => {
		const db = fresh();
		const sql = readFileSync(join(drizzleDir, `${TAG}.sql`), "utf8");
		for (const statement of sql.split("--> statement-breakpoint"))
			db.$client.exec(statement);
		runMigrations(db);
		expect(columns(db, "process_recorded")).toHaveLength(6);
	});
});
