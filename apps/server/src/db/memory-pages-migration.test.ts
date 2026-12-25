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
	memoryCheckItem,
	memoryFlag,
	memoryMapPlace,
	memoryPage,
	memoryPageCursor,
	memoryParagraph,
	memoryParagraphFact,
	memoryParagraphOff,
	memoryParagraphVersion,
	memoryRun,
	memoryRunRequest,
	memoryRunSource,
} from "./schema.js";

// The migration of Memory's pages. No text of a paragraph or a fact stands in a column: a paragraph is sealed with its
// project's page key, a flag holds a hash, and a page's title is its note's.
const TAG = "0156_memory_pages";
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
type Journal = { entries: { idx: number; tag: string; when: number }[] };
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as Journal;

const TABLES = [
	memoryPage,
	memoryParagraph,
	memoryParagraphOff,
	memoryParagraphVersion,
	memoryParagraphFact,
	memoryRun,
	memoryRunRequest,
	memoryRunSource,
	memoryPageCursor,
	memoryFlag,
	memoryCheckItem,
	memoryMapPlace,
];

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
/** A database as a release without pages left it. */
const beforePages = () => {
	const folder = mkdtempSync(join(tmpdir(), "neo-migration-"));
	cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
	cpSync(drizzleDir, folder, { recursive: true });
	const all = journal();
	const at = all.entries.findIndex((e) => e.tag === TAG);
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

const project = (db: Db, id: string) =>
	run(
		db,
		"insert into memory_project (id, name, created_at) values (?, 'neod', 1)",
		id,
	);

/** One row of every table that belongs to a project. */
function fill(db: Db, id: string) {
	project(db, id);
	run(
		db,
		"insert into memory_page (id, note_id, kind, project_id, created_at) values (?, ?, 'project', ?, 1)",
		`page-${id}`,
		`note-${id}`,
		id,
	);
	run(
		db,
		"insert into memory_paragraph (id, page_id, project_id, sealed, level, created_at, changed_at) values (?, ?, ?, x'00', 'owner', 1, 1)",
		`g-${id}`,
		`page-${id}`,
		id,
	);
	run(
		db,
		"insert into memory_paragraph_version (paragraph_id, n, sealed, level, at) values (?, 1, x'00', 'owner', 1)",
		`g-${id}`,
	);
	run(
		db,
		"insert into memory_paragraph_fact (paragraph_id, version, n, fact_id) values (?, 1, 1, 'f')",
		`g-${id}`,
	);
	run(
		db,
		"insert into memory_paragraph_off (page_id, paragraph_id, fact_id, project_id, mark, at) values (?, ?, 'f', ?, 'h', 1)",
		`page-${id}`,
		`g-${id}`,
		id,
	);
	run(
		db,
		"insert into memory_run_request (custom_id, run_id, kind, project_id, page_id, model, worst_micros) values (?, 'r', 'write', ?, ?, 'm', 1)",
		`c-${id}`,
		id,
		`page-${id}`,
	);
	run(
		db,
		"insert into memory_run_source (custom_id, kind, n, ref) values (?, 'fact', 1, 'f')",
		`c-${id}`,
	);
	run(
		db,
		"insert into memory_page_cursor (project_id, at, fact_id) values (?, 1, 'f')",
		id,
	);
	run(
		db,
		"insert into memory_flag (id, page_id, project_id, text_hash, fact_id, found_at) values (?, ?, ?, 'h', 'f', 1)",
		`flag-${id}`,
		`page-${id}`,
		id,
	);
	run(
		db,
		"insert into memory_map_place (kind, ref, project_id, x, y) values ('fact', ?, ?, 1.5, 2)",
		`f-${id}`,
		id,
	);
}

const OF_A_PROJECT = [
	"memory_paragraph",
	"memory_paragraph_version",
	"memory_paragraph_fact",
	"memory_paragraph_off",
	"memory_page_cursor",
	"memory_flag",
	"memory_map_place",
];

describe("the migration of Memory's pages", () => {
	test("is in the journal after everything before it", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === TAG);
		expect(at).toBeGreaterThan(0);
		const when = entries[at]?.when ?? 0;
		expect(when).toBeGreaterThanOrEqual(1793500156000);
		for (const earlier of entries.slice(0, at))
			expect(when).toBeGreaterThan(earlier.when);
		for (const later of entries.slice(at + 1))
			expect(later.when).toBeGreaterThan(when);
		expect(entries[at]?.idx).toBe(at);
	});

	test("applies on a database with every earlier migration, and twice", () => {
		const db = beforePages();
		expect(names(db, "memory_page")).toEqual([]);
		project(db, "p");
		runMigrations(db);
		const file = readFileSync(join(drizzleDir, `${TAG}.sql`), "utf8");
		for (const statement of file.split("--> statement-breakpoint"))
			db.$client.exec(statement);
		for (const table of TABLES)
			expect(names(db, getTableName(table)), getTableName(table)).toEqual(
				Object.values(getTableColumns(table)).map((c) => c.name),
			);
		expect(count(db, "memory_project")).toBe(1);
	});

	test("no memory table has a plain column for paragraph text", () => {
		const db = fresh();
		for (const table of TABLES)
			for (const name of names(db, getTableName(table)))
				expect(name, getTableName(table)).not.toMatch(
					/^(text|quote|title|content|body|label|name|links|answer|prompt)$/,
				);
		for (const table of ["memory_paragraph", "memory_paragraph_version"])
			expect(names(db, table)).toContain("sealed");
	});

	test("deleting a project row removes its paragraphs, versions and cursor, and leaves its requests without its id", () => {
		const db = fresh();
		run(
			db,
			"insert into memory_run (id, state, started_at) values ('r', 'done', 1)",
		);
		fill(db, "p");
		fill(db, "q");
		run(db, "delete from memory_project where id = 'p'");
		for (const table of OF_A_PROJECT) expect(count(db, table), table).toBe(1);
		// a request that is out still counts against the month, and its batch is still known
		expect(
			db.$client
				.prepare(
					"select custom_id, project_id from memory_run_request order by custom_id",
				)
				.all(),
		).toEqual([
			{ custom_id: "c-p", project_id: null },
			{ custom_id: "c-q", project_id: "q" },
		]);
		expect(count(db, "memory_run_source")).toBe(2);
		// the page row stays: its note is moved or deleted by the removal, which needs the row
		expect(count(db, "memory_page")).toBe(2);
	});

	test("a project has one page of its own, and a note is one page", () => {
		const db = fresh();
		const page = (id: string, note: string, kind: string, of: string | null) =>
			run(
				db,
				"insert into memory_page (id, note_id, kind, project_id, created_at) values (?, ?, ?, ?, 1)",
				id,
				note,
				kind,
				of,
			);
		page("a", "n1", "project", "p");
		expect(() => page("b", "n2", "project", "p")).toThrow(/UNIQUE/);
		expect(() => page("c", "n1", "topic", null)).toThrow(/UNIQUE/);
		page("d", "n3", "topic", null);
		page("e", "n4", "topic", null);
	});

	test("a disagreement is noted once for a page, a text and a fact", () => {
		const db = fresh();
		run(
			db,
			"insert into memory_run (id, state, started_at) values ('r', 'done', 1)",
		);
		fill(db, "p");
		expect(() =>
			run(
				db,
				"insert into memory_flag (id, page_id, project_id, text_hash, fact_id, found_at) values ('x', 'page-p', 'p', 'h', 'f', 2)",
			),
		).toThrow(/UNIQUE/);
	});
});
