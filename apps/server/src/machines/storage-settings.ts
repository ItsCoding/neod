import { DEFAULT_STORAGE_SETTINGS, StorageSettings } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

const KEY = "storage";

/** The stored storage settings over the defaults; anything stored that no longer validates falls back to them. */
export function readStorageSettings(db: Db): StorageSettings {
	const row = db.select().from(setting).where(eq(setting.key, KEY)).get();
	const stored = StorageSettings.safeParse(row?.value);
	return stored.success ? stored.data : { ...DEFAULT_STORAGE_SETTINGS };
}

export function writeStorageSettings(
	db: Db,
	next: StorageSettings,
	now: number,
): StorageSettings {
	const value = StorageSettings.parse(next);
	db.insert(setting)
		.values({ key: KEY, value, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value, updatedAt: now },
		})
		.run();
	return value;
}
