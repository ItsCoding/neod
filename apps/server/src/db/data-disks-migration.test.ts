import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import { dataDisk } from "./schema.js";

// The table of data disks (Disk > Drives). Found by tag, so a renumber changes the file name and the journal only.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const { entries } = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string; when: number }[] };
const at = entries.findIndex((e) => e.tag.endsWith("_data_disks"));

const row = {
	slot: "disk1",
	diskId: "0123456789abcdef0123456789abcdef",
	name: "Archive",
	fsType: "ext4",
	fsUuid: "00000000-0000-4000-8000-000000000001",
	driveId: "usb-Example_Disk_0001",
	removable: false,
	origin: "erased",
	createdAt: 1,
} as const;

describe("migration data_disks", () => {
	test("is in the journal after what was there, and every `when` is greater than the one before", () => {
		expect(at).toBeGreaterThan(
			entries.findIndex((e) => e.tag.endsWith("_memory_note_numbers")),
		);
		for (let i = 1; i < entries.length; i += 1)
			expect(entries[i]?.when).toBeGreaterThan(entries[i - 1]?.when ?? 0);
	});

	test("makes the table the schema reads; its statements run again without a change", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		db.insert(dataDisk).values(row).run();
		const sql = readFileSync(
			join(drizzleDir, `${entries[at]?.tag}.sql`),
			"utf8",
		);
		for (const statement of sql.split("--> statement-breakpoint"))
			db.$client.exec(statement);
		expect(db.select().from(dataDisk).all()).toEqual([
			{
				...row,
				encrypted: false,
				headerHere: false,
				headerShare: null,
				ejected: false,
				finished: false,
				lastMountedAt: null,
			},
		]);
	});

	test("a set up under way has a row with no file system known yet", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const { fsType: _type, fsUuid: _uuid, ...early } = row;
		db.insert(dataDisk).values(early).run();
		db.insert(dataDisk)
			.values({ ...early, slot: "disk2" })
			.run();
		expect(db.select().from(dataDisk).all()).toMatchObject([
			{ fsType: null, fsUuid: null, finished: false },
			{ fsType: null, fsUuid: null, finished: false },
		]);
	});

	test("one row for a place, and one place for a file system", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		db.insert(dataDisk).values(row).run();
		expect(() =>
			db
				.insert(dataDisk)
				.values({ ...row, fsUuid: "00000000-0000-4000-8000-000000000002" })
				.run(),
		).toThrow();
		expect(() =>
			db
				.insert(dataDisk)
				.values({ ...row, slot: "disk2" })
				.run(),
		).toThrow();
	});
});
