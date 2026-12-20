import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { setting } from "../db/schema.js";
import { readActivityPrice, writeActivityPrice } from "./activity-price.js";

let db: Db;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
});

describe("the electricity price of the Activity app", () => {
	test("no price is stored by default and read returns null", () => {
		expect(readActivityPrice(db)).toBeNull();
	});

	test("a write is read back, a second write replaces the first, null removes it", () => {
		expect(
			writeActivityPrice(db, { perKwh: 0.31, currency: "EUR" }, 1),
		).toEqual({ perKwh: 0.31, currency: "EUR" });
		expect(readActivityPrice(db)).toEqual({ perKwh: 0.31, currency: "EUR" });
		writeActivityPrice(db, { perKwh: 0, currency: "ct" }, 2);
		expect(readActivityPrice(db)).toEqual({ perKwh: 0, currency: "ct" });
		expect(writeActivityPrice(db, null, 3)).toBeNull();
		expect(readActivityPrice(db)).toBeNull();
		expect(
			db.select().from(setting).where(eq(setting.key, "activity.price")).all(),
		).toHaveLength(0);
		// removing what is not there is fine
		expect(writeActivityPrice(db, null, 4)).toBeNull();
	});

	test("a stored value that no longer validates reads as null", () => {
		db.insert(setting)
			.values({
				key: "activity.price",
				value: { perKwh: -5, currency: "EUR" },
				updatedAt: 1,
			})
			.run();
		expect(readActivityPrice(db)).toBeNull();
	});
});
