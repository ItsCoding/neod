import { MemoryNotesSettings, type MemoryNotesWho } from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import { setting } from "../../db/schema.js";

// Who writes running notes. Off until the owner chooses otherwise; a computer can be excepted. Older conversations get no
// notes: when notes were switched on, for all and for a computer taken back in, is kept here.

const KEY = "memory.notes";

const Stored = z.object({
	v: z.literal(1),
	...MemoryNotesSettings.shape,
	/** When notes were last switched on. */
	since: z.number().int().nonnegative().optional(),
	/** When a computer that had been excepted was taken back in. */
	again: z.record(z.string(), z.number().int().nonnegative()).optional(),
});
type Stored = z.infer<typeof Stored>;

function read(db: Db): Stored {
	const row = db.select().from(setting).where(eq(setting.key, KEY)).get();
	const found = Stored.safeParse(row?.value);
	// a setting that does not read makes nothing
	if (!found.success) return { v: 1, who: "off", except: [] };
	// switched on before the moment was kept: the last change of the setting, which is not before it
	if (found.data.who !== "off" && found.data.since === undefined)
		return { ...found.data, since: row?.updatedAt };
	return found.data;
}

export function readNotesSettings(db: Db): MemoryNotesSettings {
	const { who, except } = read(db);
	return { who, except };
}

function save(db: Db, next: Stored, now: number) {
	const value = Stored.parse(next);
	db.insert(setting)
		.values({ key: KEY, value, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value, updatedAt: now },
		})
		.run();
}

export function writeNotesWho(db: Db, who: MemoryNotesWho, now: number): void {
	const have = read(db);
	// from the computers to neod and back they stay switched on
	const since =
		who === "off" ? undefined : have.who === "off" ? now : have.since;
	const again = who === "off" || have.who === "off" ? undefined : have.again;
	save(db, { v: 1, who, except: have.except, since, again }, now);
}

export function writeNotesException(
	db: Db,
	device: string,
	excepted: boolean,
	now: number,
): void {
	const have = read(db);
	const others = have.except.filter((id) => id !== device);
	const back = !excepted && have.except.includes(device) && have.who !== "off";
	save(
		db,
		{
			...have,
			except: excepted ? [...others, device] : others,
			...(back ? { again: { ...have.again, [device]: now } } : {}),
		},
		now,
	);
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

/** The moment from which on this computer's conversations are noted: nothing written before it is. */
export function notesSince(db: Db, device: string): number {
	const { since, again } = read(db);
	return Math.max(since ?? 0, again?.[device] ?? 0);
}
