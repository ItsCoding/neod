import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import { stackData, stackDataOld, stackDataPlace } from "./schema.js";

// The tables of the places of apps' data. Found by tag, so a renumber changes the file name and the journal only.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const { entries } = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string; when: number }[] };
const at = entries.findIndex((e) => e.tag.endsWith("_stack_data"));

const row = {
	stackId: "aaaaaaaaaaaa",
	item: "vol-data-00000001",
	kind: "volume",
	key: "data",
	place: "disk1",
	disk: "1".repeat(32),
	volume: "demo_data.00000001.disk1.1",
	path: "/srv/disks/disk1/neod/apps/demo/vol-data-00000001.1",
	at: 1,
} as const;
const old = {
	...row,
	id: "bbbbbbbbbbbb",
	stackName: "demo",
	bytes: 5,
	why: "moved",
	ran: null,
	whole: null,
} as const;

describe("migration stack_data", () => {
	test("is in the journal after the data disks, and every `when` is greater than the one before", () => {
		expect(at).toBeGreaterThan(
			entries.findIndex((e) => e.tag.endsWith("_data_disks")),
		);
		expect(entries[at]?.idx).toBe(at);
		for (let i = 1; i < entries.length; i += 1)
			expect(entries[i]?.when).toBeGreaterThan(entries[i - 1]?.when ?? 0);
	});

	test("makes the tables the schema reads; its statements run again without a change", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		db.insert(stackData).values(row).run();
		db.insert(stackDataOld).values(old).run();
		db.insert(stackDataPlace)
			.values({ stackId: row.stackId, place: "disk1", disk: row.disk })
			.run();
		const sql = readFileSync(
			join(drizzleDir, `${entries[at]?.tag}.sql`),
			"utf8",
		);
		for (const statement of sql.split("--> statement-breakpoint"))
			db.$client.exec(statement);
		expect(db.select().from(stackData).all()).toEqual([row]);
		expect(db.select().from(stackDataOld).all()).toEqual([old]);
		expect(db.select().from(stackDataPlace).all()).toHaveLength(1);
	});

	test("a Docker volume belongs to one piece of data; any number can be as the compose file has them", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		db.insert(stackData).values(row).run();
		expect(() =>
			db
				.insert(stackData)
				.values({ ...row, stackId: "cccccccccccc" })
				.run(),
		).toThrow();
		for (const stackId of ["cccccccccccc", "dddddddddddd"])
			db.insert(stackData)
				.values({
					...row,
					stackId,
					place: "system",
					volume: null,
					path: null,
				})
				.run();
	});
});
