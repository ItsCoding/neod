import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

// The speed measured between two boxes at the last move, for the estimate of the next one ("about 40 minutes", or "not known yet"). One
// number per pair of boxes (the same for both directions), in the `setting` table.

const KEY = "box.move.speed";
const Speeds = z.record(z.string(), z.number().positive());

const pair = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

const readAll = (db: Db): Record<string, number> => {
	const row = db.select().from(setting).where(eq(setting.key, KEY)).get();
	const parsed = Speeds.safeParse(row?.value);
	return parsed.success ? parsed.data : {};
};

export const readMoveSpeed = (
	db: Db,
	from: string,
	to: string,
): number | null => readAll(db)[pair(from, to)] ?? null;

export function writeMoveSpeed(
	db: Db,
	from: string,
	to: string,
	bytesPerSecond: number,
	now: number,
): void {
	if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return;
	const value = {
		...readAll(db),
		[pair(from, to)]: Math.round(bytesPerSecond),
	};
	db.insert(setting)
		.values({ key: KEY, value, updatedAt: now })
		.onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: now } })
		.run();
}
