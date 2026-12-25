import { MemoryNotesSettings, type MemoryNotesWho } from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import { setting } from "../../db/schema.js";

// Who writes running notes. Off until the owner chooses otherwise; a computer can be excepted.

const KEY = "memory.notes";

const Stored = z.object({ v: z.literal(1), ...MemoryNotesSettings.shape });

export function readNotesSettings(db: Db): MemoryNotesSettings {
	const row = db.select().from(setting).where(eq(setting.key, KEY)).get();
	const read = Stored.safeParse(row?.value);
	// a setting that does not read makes nothing
	if (!read.success) return { who: "off", except: [] };
	const { v: _, ...settings } = read.data;
	return settings;
}

function save(db: Db, next: MemoryNotesSettings, now: number) {
	const value = { v: 1, ...MemoryNotesSettings.parse(next) };
	db.insert(setting)
		.values({ key: KEY, value, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value, updatedAt: now },
		})
		.run();
}

export function writeNotesWho(db: Db, who: MemoryNotesWho, now: number): void {
	save(db, { ...readNotesSettings(db), who }, now);
}

export function writeNotesException(
	db: Db,
	device: string,
	excepted: boolean,
	now: number,
): void {
	const have = readNotesSettings(db);
	const others = have.except.filter((id) => id !== device);
	save(db, { ...have, except: excepted ? [...others, device] : others }, now);
}

/** Whether `who` writes the notes of this computer's conversations. */
export function notesBy(
	db: Db,
	who: "computer" | "neod",
	device: string,
): boolean {
	const settings = readNotesSettings(db);
	return settings.who === who && !settings.except.includes(device);
}
