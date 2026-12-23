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

// The table of the saved ssh servers. Found by its tag, not by its number: the number may change at a rebase.
const TAG = "ssh_server";
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] };
const at = () => journal().entries.findIndex((e) => e.tag.endsWith(`_${TAG}`));

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const columns = (db: ReturnType<typeof openDb>, table: string) =>
	db.$client
		.prepare(`select name from pragma_table_info('${table}') order by cid`)
		.pluck()
		.all();

/** A database with every migration before this one. */
function dbBefore() {
	const dir = mkdtempSync(join(tmpdir(), "neo-before-ssh-server-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const all = journal();
	const old = all.entries.slice(0, at());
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
	return db;
}

const insert = (db: ReturnType<typeof openDb>) => {
	const statement = db.$client.prepare(
		"insert into ssh_server (id, name, address, user, key_source, keep, created_at, updated_at) values (?, ?, '192.168.1.50', 'user', 'own', 'auto', 1, 1)",
	);
	return (id: string, name: string) => statement.run(id, name);
};

describe("migration ssh_server", () => {
	test("is in the journal with its own file, after everything before it", () => {
		const { entries } = journal();
		expect(at()).toBeGreaterThan(0);
		const entry = entries[at()];
		expect(entry?.idx).toBe(at());
		expect(
			readFileSync(join(drizzleDir, `${entry?.tag}.sql`), "utf8"),
		).toContain("CREATE TABLE IF NOT EXISTS `ssh_server`");
	});

	// drizzle applies a migration only when its `when` is later than the last applied one: a smaller one is skipped silently
	test("every entry of the journal is later than the one before it", () => {
		const { entries } = journal();
		const late = entries.filter(
			(e, i) => i > 0 && e.when <= (entries[i - 1]?.when ?? 0),
		);
		expect(late.map((e) => e.tag)).toEqual([]);
	});

	test("a fresh database has the table and no column that could hold a password or a key", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		runMigrations(db);
		expect(columns(db, "ssh_server")).toEqual([
			"id",
			"name",
			"address",
			"port",
			"user",
			"jump_id",
			"host_key_type",
			"host_key_fingerprint",
			"host_key",
			"host_key_trusted_at",
			"sign_in",
			"key_source",
			"vault_key_id",
			"key_installed_at",
			"password_saved_at",
			"password_epoch",
			"password_refused_at",
			"password_refused_reason",
			"password_refused_question",
			"keep",
			"tmux_present",
			"tmux_checked_at",
			"colour",
			"group_name",
			"last_at",
			"last_ok",
			"last_text",
			"created_at",
			"updated_at",
		]);
	});

	test("an install from before gets the table, with the defaults; names are unique ignoring case", () => {
		const db = dbBefore();
		expect(columns(db, "ssh_server")).toEqual([]);
		runMigrations(db);
		const add = insert(db);
		add("srv-00000001", "Web");
		expect(
			db.$client
				.prepare("select port, sign_in, password_epoch, colour from ssh_server")
				.get(),
		).toEqual({
			port: 22,
			sign_in: "key",
			password_epoch: 0,
			colour: "blue",
		});
		expect(() => add("srv-00000002", "web")).toThrow(/UNIQUE/);
	});

	test("its statements can run a second time", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		insert(db)("srv-00000001", "Web");
		const sql = readFileSync(
			join(drizzleDir, `${journal().entries[at()]?.tag}.sql`),
			"utf8",
		);
		for (const statement of sql.split("--> statement-breakpoint"))
			db.$client.exec(statement);
		expect(
			db.$client.prepare("select count(*) from ssh_server").pluck().get(),
		).toBe(1);
	});
});
