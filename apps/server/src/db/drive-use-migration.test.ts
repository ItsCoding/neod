import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import {
	diskAppDay,
	diskCountState,
	diskDrive,
	diskDriveDay,
	diskProgramDay,
} from "./schema.js";

// Migration 0160: the tables of drive health and disk use. Found by tag, so a renumber changes the file name and the journal only.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const { entries } = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string; when: number }[] };
const at = entries.findIndex((e) => e.tag.endsWith("_drive_use"));

describe("migration drive_use", () => {
	test("is in the journal after what was there, and every `when` is greater than the one before", () => {
		expect(at).toBeGreaterThan(
			entries.findIndex((e) => e.tag === "0098_app_client_ports"),
		);
		for (let i = 1; i < entries.length; i += 1)
			expect(entries[i]?.when).toBeGreaterThan(entries[i - 1]?.when ?? 0);
	});

	test("makes the tables the schema reads; its statements run again without a change", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const sql = readFileSync(
			join(drizzleDir, `${entries[at]?.tag}.sql`),
			"utf8",
		);
		db.insert(diskAppDay)
			.values({
				box: "local",
				day: "2026-12-24",
				appKind: "stack",
				app: "photos",
				part: "server",
				readBytes: 1,
				writeBytes: 2,
			})
			.run();
		for (const statement of sql.split("--> statement-breakpoint"))
			db.$client.exec(statement);
		runMigrations(db);
		expect(db.select().from(diskAppDay).all()).toHaveLength(1);
		for (const table of [
			diskProgramDay,
			diskDriveDay,
			diskDrive,
			diskCountState,
		])
			expect(db.select().from(table).all()).toEqual([]);
		db.$client.close();
	});

	test("either writer of a drive and of its day can be the first", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const drive = { box: "local", drive: "0123456789abcdef" };
		db.insert(diskDrive)
			.values({ ...drive, driveId: "example-drive", seenAt: 1 })
			.run();
		expect(db.select().from(diskDrive).get()).toMatchObject({
			title: "",
			bus: "other",
			size: 0,
			ownBytes: 0,
			shortLife: false,
			summary: null,
			reading: null,
			ratingTb: null,
		});
		db.insert(diskDriveDay)
			.values({ ...drive, day: "2026-12-24", badSectors: 3 })
			.run();
		// a day only the health wrote is not a counted day
		expect(db.select().from(diskDriveDay).get()).toMatchObject({
			readBytes: 0,
			writeBytes: 0,
			coveredMs: 0,
			crcErrors: null,
		});
		db.$client.close();
	});

	test("has one row per box, day and app part", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const row = {
			box: "local",
			day: "2026-12-24",
			appKind: "machine",
			app: "build-vm",
			part: "",
			readBytes: 0,
			writeBytes: 0,
		};
		db.insert(diskAppDay).values(row).run();
		expect(() => db.insert(diskAppDay).values(row).run()).toThrow(/UNIQUE/);
		db.insert(diskAppDay)
			.values({ ...row, box: "box-0123abcd" })
			.run();
		db.$client.close();
	});
});
