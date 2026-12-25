import {
	cpSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getTableColumns, getTableName } from "drizzle-orm";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import {
	memoryActivityLoss,
	memoryAgentFile,
	memoryAgentRight,
	memoryAgentVersion,
	memoryCommit,
	memoryCount,
	memoryCountBatch,
	memoryGithubRepo,
	memoryLimit,
	memoryNote,
	memoryPr,
	memoryPrSeen,
	memoryUsage,
} from "./schema.js";

// The migrations of Memory's activity and Agent files: what computers report about their work, the pull requests asked from GitHub, the owner's notes on the
// timeline and the shared folder "Agent files". No column holds a commit subject, a branch, a title or a note as plain text.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
type Journal = { entries: { idx: number; tag: string; when: number }[] };
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as Journal;

const TABLES = [
	memoryUsage,
	memoryLimit,
	memoryCommit,
	memoryActivityLoss,
	memoryPr,
	memoryPrSeen,
	memoryGithubRepo,
	memoryCount,
	memoryCountBatch,
	memoryNote,
	memoryAgentFile,
	memoryAgentRight,
	memoryAgentVersion,
];
const TAGS = ["0152_memory_activity", "0153_memory_agent_file"];

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
});

const open = () => {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	return db;
};
type Db = ReturnType<typeof open>;
const fresh = () => {
	const db = open();
	runMigrations(db);
	return db;
};
/** A database as a release without them left it. */
const beforeActivity = () => {
	const folder = mkdtempSync(join(tmpdir(), "neo-migration-"));
	cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
	cpSync(drizzleDir, folder, { recursive: true });
	const all = journal();
	const at = all.entries.findIndex((e) => e.tag === TAGS[0]);
	writeFileSync(
		join(folder, "meta", "_journal.json"),
		JSON.stringify({ ...all, entries: all.entries.slice(0, at) }),
	);
	const db = open();
	migrate(db, { migrationsFolder: folder });
	return db;
};

const run = (db: Db, sql: string, ...values: unknown[]) =>
	db.$client.prepare(sql).run(...values);
const count = (db: Db, table: string) =>
	db.$client.prepare(`select count(*) from ${table}`).pluck().get();
const names = (db: Db, table: string) =>
	db.$client
		.prepare("select name from pragma_table_info(?)")
		.pluck()
		.all(table) as string[];

describe("the migrations of Memory's activity and Agent files", () => {
	test("are in the journal after everything before them", () => {
		const { entries } = journal();
		for (const [i, tag] of TAGS.entries()) {
			const at = entries.findIndex((e) => e.tag === tag);
			expect(at).toBeGreaterThan(0);
			const when = entries[at]?.when ?? 0;
			expect(when).toBeGreaterThanOrEqual(1793500152000 + i * 1000);
			for (const earlier of entries.slice(0, at))
				expect(when).toBeGreaterThan(earlier.when);
			expect(entries[at]?.idx).toBe(at);
		}
	});

	test("apply on the database of the release before and twice", () => {
		const db = beforeActivity();
		expect(names(db, "memory_usage")).toEqual([]);
		runMigrations(db);
		for (const table of TABLES)
			expect(names(db, getTableName(table)).sort()).toEqual(
				Object.values(getTableColumns(table))
					.map((column) => column.name)
					.sort(),
			);
		for (const tag of TAGS)
			for (const statement of readFileSync(
				join(drizzleDir, `${tag}.sql`),
				"utf8",
			).split("--> statement-breakpoint"))
				db.$client.exec(statement);
	});

	test("deleting a project takes its activity, its pull requests and its notes", () => {
		const db = fresh();
		run(
			db,
			"insert into memory_project (id, name, created_at) values ('p', 'garden-planner', 1)",
		);
		run(
			db,
			"insert into memory_usage (device_id, session, key, project_id, at, model, agent, input, output, cache_read, cache_write) values ('d', 's', 'k', 'p', 1, 'claude-x', 0, 1, 1, 1, 1)",
		);
		run(
			db,
			"insert into memory_commit (project_id, sha, author, device_id, at, nth, added, removed, files, by_claude) values ('p', 'abc', 'x', 'd', 1, 0, 1, 1, 1, 0)",
		);
		run(db, "insert into memory_pr (project_id, number) values ('p', 1)");
		run(
			db,
			"insert into memory_pr_seen (project_id, number, action, at, device_id) values ('p', 1, 'created', 1, 'd')",
		);
		run(db, "insert into memory_github_repo (project_id) values ('p')");
		run(
			db,
			"insert into memory_note (id, project_id, at, sealed, created_at) values ('n', 'p', 1, x'00', 1)",
		);
		run(
			db,
			"insert into memory_note (id, project_id, at, sealed, created_at) values ('m', null, 1, x'00', 1)",
		);
		run(db, "delete from memory_project where id = 'p'");
		for (const table of [
			"memory_usage",
			"memory_commit",
			"memory_pr",
			"memory_pr_seen",
			"memory_github_repo",
		])
			expect(count(db, table)).toBe(0);
		expect(count(db, "memory_note")).toBe(1);
	});

	test("counts know no project, session or folder", () => {
		const db = fresh();
		for (const table of ["memory_count", "memory_count_batch"])
			expect(
				names(db, table).filter((name) =>
					/project|session|folder|local|path|name|title/.test(name),
				),
			).toEqual([]);
	});

	test("no column holds a commit subject, a branch, a title or a note as plain text", () => {
		const db = fresh();
		for (const table of TABLES)
			for (const name of names(db, getTableName(table)))
				expect(name).not.toMatch(/^(subject|branch|title|text|note)$/);
	});
});
