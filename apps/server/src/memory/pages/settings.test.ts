import { MemoryPageSettings } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { setting } from "../../db/schema.js";
import { readPageSettings, writePageSettings } from "./settings.js";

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

const OFF = MemoryPageSettings.parse({});

describe("the settings of page writing", () => {
	test("off until the owner switches it on", () => {
		expect(readPageSettings(fresh())).toEqual(OFF);
	});

	test("are read as written, and again after a change", () => {
		const db = fresh();
		const next = {
			on: true,
			at: "03:30",
			model: "claude-haiku-5-5",
			limitUsd: 2,
			checkMine: false,
		} as const;
		writePageSettings(db, next, 10);
		expect(readPageSettings(db)).toEqual(next);
		writePageSettings(db, { ...next, on: false }, 20);
		expect(readPageSettings(db)).toEqual({ ...next, on: false });
		expect(
			db.select().from(setting).where(eq(setting.key, "memory.pages")).all(),
		).toMatchObject([{ key: "memory.pages", updatedAt: 20 }]);
	});

	test("a setting that does not read sends nothing", () => {
		const db = fresh();
		for (const value of [{ v: 1, on: true, all: true }, { on: true }, "on"]) {
			db.delete(setting).run();
			db.insert(setting)
				.values({ key: "memory.pages", value, updatedAt: 1 })
				.run();
			expect(readPageSettings(db)).toEqual(OFF);
		}
	});

	test("what is not a setting is not written", () => {
		const db = fresh();
		expect(() => writePageSettings(db, { ...OFF, at: "25:00" }, 1)).toThrow();
		expect(
			db.select().from(setting).where(eq(setting.key, "memory.pages")).all(),
		).toEqual([]);
	});
});
