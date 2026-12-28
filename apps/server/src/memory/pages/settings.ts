import { MemoryPageSettings, storedModelName } from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import { setting } from "../../db/schema.js";

// Whether pages are written at night, when, with what model and up to what cost. Off until the owner switches it on, apart
// from drawing facts: it uses whatever facts there are.

const KEY = "memory.pages";

const Stored = z.strictObject({
	v: z.literal(1),
	...MemoryPageSettings.shape,
});

export function readPageSettings(db: Db): MemoryPageSettings {
	const row = db.select().from(setting).where(eq(setting.key, KEY)).get();
	const read = Stored.safeParse(row?.value);
	// a setting that does not read sends nothing
	if (!read.success) return MemoryPageSettings.parse({});
	const { v: _, ...settings } = read.data;
	return settings;
}

export function writePageSettings(
	db: Db,
	next: MemoryPageSettings,
	now: number,
): void {
	const parsed = MemoryPageSettings.parse(next);
	const value = { v: 1, ...parsed, model: storedModelName(parsed.model) };
	db.insert(setting)
		.values({ key: KEY, value, updatedAt: now })
		.onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: now } })
		.run();
}
