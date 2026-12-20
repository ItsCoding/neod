import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { setting } from "../db/schema.js";
import {
	readStorageSettings,
	writeStorageSettings,
} from "./storage-settings.js";

let db: Db;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
});

describe("storage settings", () => {
	test("default to a reserve of 10 %", () => {
		expect(readStorageSettings(db)).toEqual({ reservePercent: 10 });
	});

	test("a written value is read back and overwritten", () => {
		writeStorageSettings(db, { reservePercent: 20 }, 1);
		expect(readStorageSettings(db)).toEqual({ reservePercent: 20 });
		writeStorageSettings(db, { reservePercent: 5 }, 2);
		expect(readStorageSettings(db)).toEqual({ reservePercent: 5 });
	});

	test("an invalid value is refused on write", () => {
		for (const reservePercent of [4, 51, 12.5])
			expect(() => writeStorageSettings(db, { reservePercent }, 1)).toThrow();
		expect(readStorageSettings(db)).toEqual({ reservePercent: 10 });
	});

	test("a stored value that no longer validates falls back to the default", () => {
		db.insert(setting)
			.values({ key: "storage", value: { reservePercent: 99 }, updatedAt: 1 })
			.run();
		expect(readStorageSettings(db)).toEqual({ reservePercent: 10 });
		db.update(setting)
			.set({ value: "garbage" })
			.where(eq(setting.key, "storage"))
			.run();
		expect(readStorageSettings(db)).toEqual({ reservePercent: 10 });
	});
});
