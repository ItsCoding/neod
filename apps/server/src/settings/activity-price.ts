import { PriceSetting } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

const KEY = "activity.price";

/** The stored price, or null when none is set (or what is stored no longer validates: no price, no cost line). */
export function readActivityPrice(db: Db): PriceSetting {
	const row = db.select().from(setting).where(eq(setting.key, KEY)).get();
	if (!row) return null;
	const stored = PriceSetting.safeParse(row.value);
	return stored.success ? stored.data : null;
}

/** Stores the price; null removes it. Returns what is stored afterwards. */
export function writeActivityPrice(
	db: Db,
	next: PriceSetting,
	now: number,
): PriceSetting {
	const value = PriceSetting.parse(next);
	if (value === null) {
		db.delete(setting).where(eq(setting.key, KEY)).run();
		return null;
	}
	db.insert(setting)
		.values({ key: KEY, value, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value, updatedAt: now },
		})
		.run();
	return value;
}
