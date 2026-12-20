import {
	DEFAULT_DROP_SETTINGS,
	type DropSettings,
	DropSettingsSchema,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

const KEY = "drop.settings";

/** The stored Drop settings over the defaults; anything stored that no longer validates falls back to them. */
export function readDropSettings(db: Db): DropSettings {
	const row = db.select().from(setting).where(eq(setting.key, KEY)).get();
	const stored = DropSettingsSchema.safeParse(row?.value);
	return stored.success ? stored.data : structuredClone(DEFAULT_DROP_SETTINGS);
}

export function writeDropSettings(
	db: Db,
	next: DropSettings,
	now: number,
): void {
	const value = DropSettingsSchema.parse(next);
	db.insert(setting)
		.values({ key: KEY, value, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value, updatedAt: now },
		})
		.run();
}
