import { MemoryDrawSettings, MemoryId, storedModelName } from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import { setting } from "../../db/schema.js";

// Whether facts are drawn, with what and up to what cost. Off until the owner switches it on. `since`: the last time it was
// switched on; only what ended after that is drawn, unless the owner asks for a project's older sessions (`older`).

const KEY = "memory.draw";

const Stored = z.object({
	v: z.literal(1),
	...MemoryDrawSettings.shape,
	since: z.number().int().nonnegative().nullable(),
	older: z.array(MemoryId),
});

export type DrawSettings = MemoryDrawSettings & {
	since: number | null;
	/** Projects whose sessions from before `since` are drawn too. */
	older: string[];
};

const OFF = (): DrawSettings => ({
	...MemoryDrawSettings.parse({}),
	since: null,
	older: [],
});

export function readDrawSettings(db: Db): DrawSettings {
	const row = db.select().from(setting).where(eq(setting.key, KEY)).get();
	const read = Stored.safeParse(row?.value);
	// a setting that does not read sends nothing
	if (!read.success) return OFF();
	const { v: _, ...settings } = read.data;
	return settings;
}

function save(db: Db, next: DrawSettings, now: number) {
	const value = { v: 1, ...next, model: storedModelName(next.model) };
	db.insert(setting)
		.values({ key: KEY, value, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value, updatedAt: now },
		})
		.run();
}

export function writeDrawSettings(
	db: Db,
	next: MemoryDrawSettings,
	now: number,
): void {
	const have = readDrawSettings(db);
	const switchedOn = next.on && !have.on;
	save(
		db,
		{
			...MemoryDrawSettings.parse(next),
			since: switchedOn ? now : have.since,
			older: switchedOn ? [] : have.older,
		},
		now,
	);
}

export function addOlder(db: Db, project: string, now: number): void {
	const have = readDrawSettings(db);
	if (!have.older.includes(project))
		save(db, { ...have, older: [...have.older, project] }, now);
}
