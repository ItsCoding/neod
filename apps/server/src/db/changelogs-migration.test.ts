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
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0041 (Maintenance M3): the changelog report table and `assistant_usage.source`.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

describe("migration 0041_changelogs", () => {
	test("is in the journal after 0039 (0040 is the vulnerability lane's) with a later `when`", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0041_changelogs");
		expect(at).toBeGreaterThan(0);
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
	});

	test("creates changelog_report with its columns", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		expect(
			db.$client
				.prepare(
					"select name from pragma_table_info('changelog_report') order by cid",
				)
				.pluck()
				.all(),
		).toEqual([
			"id",
			"target_kind",
			"target_ref",
			"title",
			"update_hash",
			"status",
			"risk",
			"summary",
			"breaking",
			"actions",
			"sources",
			"read",
			"model",
			"input_tokens",
			"output_tokens",
			"web_searches",
			"web_fetches",
			"cost_micros",
			"created_at",
			"job_id",
		]);
	});

	test("a database at 0039 with usage rows takes 0041: old rows get source `chat`, nothing is lost", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-at-0039-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const all = journal();
		const old = all.entries.filter((e) => e.tag.slice(0, 4) <= "0039");
		mkdirSync(join(dir, "meta"));
		writeFileSync(
			join(dir, "meta", "_journal.json"),
			JSON.stringify({ ...all, entries: old }),
		);
		for (const e of old)
			copyFileSync(join(drizzleDir, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		migrate(db, { migrationsFolder: dir });
		const sql = db.$client;
		sql
			.prepare(
				"insert into assistant_usage (id, model, cost_micros, created_at) values ('u1', 'claude-sonnet-5-5', 77, 5)",
			)
			.run();

		runMigrations(db);
		runMigrations(db);

		expect(
			sql
				.prepare(
					"select source, cost_micros from assistant_usage where id = 'u1'",
				)
				.get(),
		).toEqual({ source: "chat", cost_micros: 77 });
		expect(
			sql.prepare("select count(*) from __drizzle_migrations").pluck().get(),
		).toBe(all.entries.length);
		expect(sql.pragma("integrity_check", { simple: true })).toBe("ok");
	});
});
