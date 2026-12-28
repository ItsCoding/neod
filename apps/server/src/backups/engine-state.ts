import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

// What the backup engine remembers between two starts of neo, in the `setting` table (state encryption, E2 retention; reviews 7 and 8):
//   - the snapshots of the repository that no backup row owns (kept, never forgotten, listed on Home), per machine, so that the Home item
//     does not vanish with a restart until the next backup of that machine has finished (N3-m2);
//   - the ids of backups whose row was marked `failed` by the start-up sweep or by an interrupted job, not by the backup itself: such a failure
//     is not evidence that the snapshot is a leftover, and the snapshot of a good backup must not be forgotten for it (N3-m1).

const UNOWNED_KEY = "vm_backup.unowned";
const LOST_KEY = "vm_backup.lost";
/** The newest this many ids are kept: the rows of old backups are pruned long before. */
const LOST_MAX = 500;

const Unowned = z.record(z.string(), z.array(z.string()));
const Lost = z.array(z.string());

function read<T>(db: Db, key: string, schema: z.ZodType<T>): T | null {
	const row = db.select().from(setting).where(eq(setting.key, key)).get();
	const parsed = schema.safeParse(row?.value);
	return parsed.success ? parsed.data : null;
}

function write(db: Db, key: string, value: unknown, now: number): void {
	db.insert(setting)
		.values({ key, value, updatedAt: now })
		.onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: now } })
		.run();
}

/** Per machine uuid: the snapshot ids no backup row owns. */
export const readUnowned = (db: Db): Record<string, string[]> =>
	read(db, UNOWNED_KEY, Unowned) ?? {};

export const writeUnowned = (
	db: Db,
	value: Record<string, string[]>,
	now: number,
): void => write(db, UNOWNED_KEY, value, now);

/** The ids of backups that were marked failed without the backup saying so. */
export const readLost = (db: Db): string[] => read(db, LOST_KEY, Lost) ?? [];

export function addLost(db: Db, id: string, now: number): void {
	const have = readLost(db);
	if (have.includes(id)) return;
	write(db, LOST_KEY, [...have, id].slice(-LOST_MAX), now);
}

// ---- the old disks a restore had to leave in a pool (m-M) ----
//
// A restore over a machine deletes the disks it replaced. When that is refused (another machine or a snapshot still uses the disk) the
// disk stays; the job says so in its result and the server writes it here, so that it is shown until it is gone and can be removed.

const OLD_DISKS_KEY = "vm_backup.old_disks";

export const OldDisk = z.object({
	/** The box whose pool has the disk (`local` for this server). */
	box: z.string(),
	pool: z.string(),
	volume: z.string(),
	/** The machine that was restored (its name then). */
	machine: z.string(),
	machineUuid: z.string(),
	why: z.string(),
	since: z.number(),
	/** The volume's size when it was left: a volume of that name that is another size is not the one that was left. */
	capacityBytes: z.number().nullable(),
	/** Left by a move, or by a restore that did not end well: never removed by itself, only by the owner (a machine may have been on it). */
	manual: z.boolean().optional(),
});
export type OldDisk = z.infer<typeof OldDisk>;

export const sameOldDisk = (
	a: Pick<OldDisk, "box" | "pool" | "volume">,
	b: Pick<OldDisk, "box" | "pool" | "volume">,
): boolean => a.box === b.box && a.pool === b.pool && a.volume === b.volume;

export const readOldDisks = (db: Db): OldDisk[] =>
	read(db, OLD_DISKS_KEY, z.array(OldDisk)) ?? [];

export const writeOldDisks = (db: Db, value: OldDisk[], now: number): void =>
	write(db, OLD_DISKS_KEY, value, now);
