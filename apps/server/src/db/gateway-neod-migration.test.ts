import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import { gatewayNeod } from "./schema.js";

// Migration 0130: the addresses the owner marked as another neod. Found by tag, so a renumber changes the file name only.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const journal = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { tag: string; when: number }[] };
const at = journal.entries.findIndex((e) => e.tag.endsWith("_gateway_neod"));

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

describe("0130 gateway neod", () => {
	test("is in the journal, newer than the one before it", () => {
		expect(at).toBeGreaterThan(0);
		expect(journal.entries[at]?.when).toBeGreaterThan(
			journal.entries[at - 1]?.when ?? 0,
		);
	});

	test("creates one mark for each owner and slot, and can run again", () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		const sql = readFileSync(
			join(drizzleDir, `${journal.entries[at]?.tag}.sql`),
			"utf8",
		);
		db.$client.exec(sql);
		const row = {
			ownerKind: "app" as const,
			ownerRef: "a1",
			host: "neo.lab2.example.com",
			createdAt: 1,
		};
		db.insert(gatewayNeod).values(row).run();
		expect(db.select().from(gatewayNeod).all()).toEqual([
			{ ...row, ownerSlot: "" },
		]);
		expect(() => db.insert(gatewayNeod).values(row).run()).toThrow(/UNIQUE/);
	});
});
