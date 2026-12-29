import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import { dataDiskKey } from "./schema.js";

// The confirmations that a recovery key is written down. Found by tag, so a renumber changes the file name and the journal only.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const { entries } = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string; when: number }[] };
const at = entries.findIndex((e) => e.tag.endsWith("_data_disk_keys"));

describe("migration data_disk_keys", () => {
	test("is in the journal after the data disks, and every `when` is greater than the one before", () => {
		expect(at).toBeGreaterThan(
			entries.findIndex((e) => e.tag.endsWith("_data_disks")),
		);
		expect(entries[at]?.idx).toBe(at);
		for (let i = 1; i < entries.length; i += 1)
			expect(entries[i]?.when).toBeGreaterThan(entries[i - 1]?.when ?? 0);
	});

	test("makes the table the schema reads, with no place for a key; its statement runs again without a change", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const row = {
			slot: "disk1",
			diskId: "ab".repeat(16),
			confirmedAt: 5,
			confirmedBy: "owner",
		};
		db.insert(dataDiskKey).values(row).run();
		db.$client.exec(
			readFileSync(join(drizzleDir, `${entries[at]?.tag}.sql`), "utf8"),
		);
		expect(db.select().from(dataDiskKey).all()).toEqual([row]);
		expect(
			db.$client
				.prepare("SELECT name FROM pragma_table_info('data_disk_key')")
				.pluck()
				.all(),
		).toEqual(["slot", "disk_id", "confirmed_at", "confirmed_by"]);
	});
});
