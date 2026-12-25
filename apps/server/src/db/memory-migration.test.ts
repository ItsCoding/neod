import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getTableColumns, getTableName } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import {
	memoryAnswer,
	memoryDevice,
	memoryGrant,
	memoryProject,
	memorySession,
} from "./schema.js";

// The migration of Memory's tables (projects, computers, answers, grants, sessions). Its number leaves a gap on purpose and it
// comes after everything before it: drizzle runs only entries whose `when` is greater than the last one a database has run.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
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
type Db = ReturnType<typeof fresh>;

const run = (db: Db, sql: string, ...values: unknown[]) =>
	db.$client.prepare(sql).run(...values);
const count = (db: Db, table: string) =>
	db.$client.prepare(`select count(*) from ${table}`).pluck().get();

const project = (db: Db, id: string, key: string | null = null) =>
	run(
		db,
		"insert into memory_project (id, name, repository_key, created_at) values (?, 'neod', ?, 1)",
		id,
		key,
	);
const device = (db: Db, id: string, token = `t-${id}`) =>
	run(
		db,
		"insert into memory_device (id, name, platform, token_id, created_at) values (?, 'laptop', 'linux', ?, 1)",
		id,
		token,
	);
const answer = (db: Db, projectId: string, deviceId: string, local: string) =>
	run(
		db,
		"insert into memory_answer (project_id, device_id, local_id) values (?, ?, ?)",
		projectId,
		deviceId,
		local,
	);
const session = (
	db: Db,
	id: string,
	projectId: string,
	deviceId: string,
	external: string,
) =>
	run(
		db,
		"insert into memory_session (id, project_id, device_id, external_id, started_at, last_at) values (?, ?, ?, ?, 1, 1)",
		id,
		projectId,
		deviceId,
		external,
	);

describe("the migration of Memory's tables", () => {
	test("is in the journal after everything before it", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === "0150_memory");
		expect(at).toBeGreaterThan(0);
		const when = entries[at]?.when ?? 0;
		for (const earlier of entries.slice(0, at))
			expect(when).toBeGreaterThan(earlier.when);
		for (const later of entries.slice(at + 1))
			expect(later.when).toBeGreaterThan(when);
		expect(entries[at]?.idx).toBe(at);
	});

	test("creates the columns the schema names, and runs a second time without an error", () => {
		const db = fresh();
		const file = readFileSync(join(drizzleDir, "0150_memory.sql"), "utf8");
		for (const statement of file.split("--> statement-breakpoint"))
			db.$client.exec(statement);
		for (const table of [
			memoryProject,
			memoryDevice,
			memoryAnswer,
			memoryGrant,
			memorySession,
		]) {
			const columns = db.$client
				.prepare("select name from pragma_table_info(?)")
				.pluck()
				.all(getTableName(table));
			expect(columns, getTableName(table)).toEqual(
				Object.values(getTableColumns(table)).map((c) => c.name),
			);
		}
	});

	test("starts an answer, a session and a project empty", () => {
		const db = fresh();
		project(db, "p");
		device(db, "d");
		answer(db, "p", "d", "l");
		session(db, "s", "p", "d", "e");
		expect(db.select().from(memoryProject).get()?.blocked).toBe(false);
		expect(db.select().from(memoryDevice).get()?.waiting).toBeNull();
		expect(db.select().from(memoryAnswer).get()).toMatchObject({
			folder: null,
			answer: null,
			older: null,
			revision: 0,
			decidedAt: null,
			decidedIn: null,
			keepPending: false,
		});
		expect(db.select().from(memorySession).get()).toMatchObject({
			title: "",
			rows: 0,
			bytes: 0,
			indexedRows: 0,
		});
	});

	test("two projects may hold one repository: content is never merged", () => {
		const db = fresh();
		project(db, "a");
		project(db, "b");
		project(db, "c", "git.example.com/user/neod");
		project(db, "d", "git.example.com/user/neod");
		expect(count(db, "memory_project")).toBe(4);
	});

	test("one answer per computer and folder, one session per project, id and computer, one computer per token", () => {
		const db = fresh();
		project(db, "p");
		project(db, "q");
		device(db, "d");
		device(db, "e");
		answer(db, "p", "d", "l");
		expect(() => answer(db, "q", "d", "l")).toThrow(/UNIQUE/);
		answer(db, "p", "e", "l");
		// Two folders of one computer may be the same repository.
		answer(db, "p", "d", "l2");
		session(db, "s1", "p", "d", "x");
		expect(() => session(db, "s2", "p", "d", "x")).toThrow(/UNIQUE/);
		// the same session taken up on a second computer is that computer's own part
		session(db, "s2", "p", "e", "x");
		session(db, "s3", "q", "d", "x");
		expect(() => device(db, "f", "t-d")).toThrow(/UNIQUE/);
	});

	test("a project takes its answers, grants and sessions with it, a computer with sessions stays", () => {
		const db = fresh();
		device(db, "d");
		for (const id of ["p", "q"]) {
			project(db, id);
			answer(db, id, "d", `l-${id}`);
			session(db, `s-${id}`, id, "d", "x");
			run(
				db,
				"insert into memory_grant (device_id, project_id) values ('d', ?)",
				id,
			);
		}
		expect(() => run(db, "delete from memory_device where id = 'd'")).toThrow(
			/FOREIGN KEY/,
		);
		run(db, "delete from memory_project where id = 'p'");
		for (const table of ["memory_answer", "memory_grant", "memory_session"])
			expect(count(db, table), table).toBe(1);
	});

	test("what links a computer's connections goes with them, and with the answer it was said of", () => {
		const db = fresh();
		for (const id of ["d", "e"]) device(db, id);
		project(db, "p");
		answer(db, "p", "d", "l");
		for (const sql of [
			"insert into memory_installation (device_id, installation) values ('d', 'h')",
			"insert into memory_same (device_id, as_id) values ('e', 'd')",
			"insert into memory_lift (device_id, local_id, by_device, level, revision) values ('d', 'l', 'e', 1, 0)",
		])
			run(db, sql);
		// no lift without the answer it is said of
		expect(() =>
			run(
				db,
				"insert into memory_lift (device_id, local_id, by_device, level, revision) values ('d', 'other', 'e', 1, 0)",
			),
		).toThrow(/FOREIGN KEY/);
		run(db, "delete from memory_project where id = 'p'");
		expect(count(db, "memory_lift")).toBe(0);
		run(db, "delete from memory_device");
		for (const table of ["memory_installation", "memory_same"])
			expect(count(db, table), table).toBe(0);
	});
});
