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
import { StackStore } from "../stacks/store.js";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0044 (stack files): three nullable columns on `stack_revision` for the snapshot of a stack's files.
const TAG = "0044_stack_files";
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const OLD_ROW =
	"insert into stack_revision (stack_id, rev, at, trigger, message, compose_text, compose_sha256, env_plain, secret_keys, images, risks, result) values ('s1', 1, 5, 'manual', 'm', 'services: {}', 'abc', '{}', '[]', '[]', '[]', 'succeeded')";

describe(`migration ${TAG}`, () => {
	test("is in the journal after 0043 with a later `when` and an idx equal to its position", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === TAG);
		expect(at).toBeGreaterThan(0);
		expect(entries[at - 1]?.tag).toBe("0043_netflows");
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(entries[at]?.idx).toBe(at);
	});

	test("adds files_commit, files_changed and files_note, all nullable", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		const columns = db.$client
			.prepare(
				"select name, \"notnull\" from pragma_table_info('stack_revision')",
			)
			.all() as { name: string; notnull: number }[];
		for (const name of ["files_commit", "files_changed", "files_note"]) {
			expect(columns.find((c) => c.name === name)).toEqual({
				name,
				notnull: 0,
			});
		}
	});

	test("a revision row from before the migration reads back with nulls, nothing lost", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-at-0043-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const all = journal();
		const old = all.entries.filter((e) => e.tag.slice(0, 4) <= "0043");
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
		db.$client.prepare(OLD_ROW).run();

		runMigrations(db);
		runMigrations(db);

		const revision = new StackStore(db).revision("s1", 1);
		expect(revision).toMatchObject({
			rev: 1,
			composeText: "services: {}",
			filesCommit: null,
			filesChanged: null,
			filesNote: null,
		});
		expect(
			db.$client
				.prepare("select count(*) from __drizzle_migrations")
				.pluck()
				.get(),
		).toBe(all.entries.length);
		expect(db.$client.pragma("integrity_check", { simple: true })).toBe("ok");
	});

	test("a row round-trips filesChanged JSON, the commit and the note through StackStore", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		db.$client.prepare(OLD_ROW).run();
		const store = new StackStore(db);
		const changed = {
			entries: [
				{ path: "app.txt", change: "A" as const, bytes: 4 },
				{ path: "old.txt", change: "D" as const, bytes: 0 },
			],
			total: 2,
		};
		store.updateRevision("s1", 1, {
			filesCommit: "a".repeat(40),
			filesChanged: changed,
			filesNote: null,
		});
		expect(store.revision("s1", 1)).toMatchObject({
			filesCommit: "a".repeat(40),
			filesChanged: changed,
			filesNote: null,
		});
		store.updateRevision("s1", 1, {
			filesCommit: null,
			filesChanged: null,
			filesNote: "the files are 60 MB (the limit is 50 MB)",
		});
		expect(store.revision("s1", 1)).toMatchObject({
			filesCommit: null,
			filesChanged: null,
			filesNote: "the files are 60 MB (the limit is 50 MB)",
		});
	});
});
