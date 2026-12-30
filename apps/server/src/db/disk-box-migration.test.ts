import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";

// Migration 0169 (the Disk app of a second box): `disk_scan` says which computer a scan is of.
const TAG = "0169_disk_scan_box";
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = () =>
	JSON.parse(
		readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] };

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function opened() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	return db;
}

/** The statements of one migration file. */
const statements = (tag: string): string[] =>
	readFileSync(join(drizzleDir, `${tag}.sql`), "utf8").split(
		"--> statement-breakpoint",
	);

describe(`migration ${TAG}`, () => {
	test("is in the journal after the data disks with a later `when` and an idx equal to its position", () => {
		const { entries } = journal();
		const at = entries.findIndex((e) => e.tag === TAG);
		const disks = entries.findIndex((e) => e.tag === "0166_data_disks");
		expect(disks).toBeGreaterThan(0);
		expect(at).toBeGreaterThan(disks);
		expect(entries[at]?.idx).toBe(at);
		expect(entries[at]?.when).toBeGreaterThan(entries[at - 1]?.when ?? 0);
		expect(readdirSync(drizzleDir)).toContain(`${TAG}.sql`);
	});

	test("the scans there were stay as they are and are this server's", () => {
		const db = opened();
		for (const sql of statements("0048_disk_scan")) db.$client.exec(sql);
		const tree = Buffer.from([0x1f, 0x8b, 1, 2, 3]);
		db.$client
			.prepare(
				"insert into disk_scan (root, kind, started_at, finished_at, state, total_disk, tree, skipped, origin) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run("/", "local", 5, 9, "done", 77, tree, '["/home"]', "nightly");
		db.$client
			.prepare(
				"insert into disk_scan (root, kind, started_at, finished_at, state, error) values (?, ?, ?, ?, ?, ?)",
			)
			.run("/mnt/neo/media", "nas", 6, 7, "failed", "no");
		const before = db.$client.prepare("select * from disk_scan").all();

		for (const sql of statements(TAG)) db.$client.exec(sql);

		expect(db.$client.prepare("select * from disk_scan").all()).toEqual(
			before.map((row) => ({ ...(row as object), box: "local" })),
		);
	});

	test("there is an index that starts with the box", () => {
		const db = opened();
		runMigrations(db);
		expect(
			db.$client
				.prepare("select name from pragma_index_info('disk_scan_box_root_idx')")
				.pluck()
				.all(),
		).toEqual(["box", "root", "started_at"]);
	});

	test("a second run of the migrator is a no-op", () => {
		const db = opened();
		runMigrations(db);
		db.$client
			.prepare(
				"insert into disk_scan (box, root, kind, started_at, state) values ('box-0a1b2c3d', '/', 'local', 5, 'running')",
			)
			.run();
		migrate(db, { migrationsFolder: drizzleDir });
		expect(
			db.$client.prepare("select box from disk_scan").pluck().all(),
		).toEqual(["box-0a1b2c3d"]);
	});
});
