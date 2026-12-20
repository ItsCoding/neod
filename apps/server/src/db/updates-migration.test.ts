import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migrations 0028 (apt run history) and 0029 (image update policy and its history): they create their tables and may run
// again on a database that already has them (a restored backup, a build that ran them) without losing a row.

const sql = (file: string) =>
	readFileSync(
		fileURLToPath(new URL(`../../drizzle/${file}`, import.meta.url)),
		"utf8",
	);

describe("migration 0028_apt_runs", () => {
	test("creates apt_run, takes rows, and running the file again keeps them", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		db.$client
			.prepare(
				"insert into apt_run (id, kind, state, started_at) values ('r1', 'check', 'running', 5)",
			)
			.run();
		db.$client.exec(sql("0028_apt_runs.sql"));
		const rows = db.$client
			.prepare("select id, summary, log, result from apt_run")
			.all();
		expect(rows).toEqual([{ id: "r1", summary: "", log: "", result: null }]);
		db.$client.close();
	});

	test("an upgrade from a database at 0027 (tables absent) gets them", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		db.$client.exec(
			"drop table apt_run; drop table stack_image_policy; drop table image_policy_run;",
		);
		db.$client.exec(sql("0028_apt_runs.sql"));
		db.$client.exec(sql("0029_image_policy.sql"));
		const names = db.$client
			.prepare(
				"select name from sqlite_master where type = 'table' and name in ('apt_run','stack_image_policy','image_policy_run') order by name",
			)
			.all()
			.map((r) => (r as { name: string }).name);
		expect(names).toEqual([
			"apt_run",
			"image_policy_run",
			"stack_image_policy",
		]);
		db.$client.close();
	});
});

describe("migration 0029_image_policy", () => {
	test("both tables take rows and running the file again keeps them", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		db.$client
			.prepare(
				"insert into stack_image_policy (stack_id, mode, updated_at) values ('s1', 'auto', 1)",
			)
			.run();
		db.$client
			.prepare(
				"insert into image_policy_run (id, at, stack, ref, remote_digest, result) values ('p1', 2, 'web', 'nginx:1', 'sha256:ab', 'started')",
			)
			.run();
		db.$client.exec(sql("0029_image_policy.sql"));
		expect(
			db.$client.prepare("select mode from stack_image_policy").all(),
		).toEqual([{ mode: "auto" }]);
		expect(
			db.$client.prepare("select detail from image_policy_run").all(),
		).toEqual([{ detail: "" }]);
		db.$client.close();
	});
});
