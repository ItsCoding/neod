import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0170: an index over the time of the audit rows. It changes no row and may run again.

const sql = readFileSync(
	fileURLToPath(
		new URL("../../drizzle/0170_audit_ts_idx.sql", import.meta.url),
	),
	"utf8",
);

test("0170_audit_ts_idx: the index is there and used, running it again changes nothing", () => {
	const db = openDb(":memory:");
	runMigrations(db);
	const names = () =>
		db.$client
			.prepare(
				"select name from sqlite_master where type = 'index' and tbl_name = 'audit' and name like 'audit_%' order by name",
			)
			.all()
			.map((row) => (row as { name: string }).name);
	expect(names()).toEqual(["audit_action_ts_idx", "audit_ts_idx"]);
	db.$client
		.prepare("insert into audit (ts, action) values (5, 'login.success')")
		.run();
	// a database that ran all migrations before this one
	db.$client.exec("drop index audit_ts_idx");
	db.$client.exec(sql);
	db.$client.exec(sql);
	expect(names()).toEqual(["audit_action_ts_idx", "audit_ts_idx"]);
	expect(db.$client.prepare("select ts, action from audit").all()).toEqual([
		{ ts: 5, action: "login.success" },
	]);
	const plan = db.$client
		.prepare("explain query plan select id from audit where ts < 9")
		.all() as { detail: string }[];
	expect(plan.map((row) => row.detail).join()).toContain("audit_ts_idx");
	db.$client.close();
});
