import { DataSlot } from "@neo/shared";
import { and, asc, eq } from "drizzle-orm";
import { durably } from "../../db/durably.js";
import type { Db } from "../../db/open.js";
import {
	dataDisk,
	dataDiskKey,
	stackData,
	stackDataOld,
	stackDataPlace,
} from "../../db/schema.js";
import { readDropSettings } from "../../settings/drop.js";

// The data disks neod remembers: one row for each place under /srv/disks (table `data_disk`, 0166).

export type DataDiskRow = typeof dataDisk.$inferSelect & { slot: DataSlot };
export type NewDataDisk = Omit<
	DataDiskRow,
	| "encrypted"
	| "headerHere"
	| "headerShare"
	| "ejected"
	| "finished"
	| "lastMountedAt"
>;
export type DataDiskPatch = Partial<
	Pick<
		DataDiskRow,
		| "name"
		| "diskId"
		| "origin"
		| "ejected"
		| "driveId"
		| "lastMountedAt"
		| "fsType"
		| "fsUuid"
		| "encrypted"
		| "headerHere"
		| "headerShare"
		| "removable"
		| "finished"
	>
>;

/** A disk by its place and its own id: another one can be at the place by now. */
type DiskAt = Pick<DataDiskRow, "slot" | "diskId">;

const rowOf = (row: typeof dataDisk.$inferSelect): DataDiskRow => ({
	...row,
	slot: DataSlot.parse(row.slot),
});

export class DataDiskStore {
	constructor(private readonly db: Db) {}

	list(): DataDiskRow[] {
		return this.db
			.select()
			.from(dataDisk)
			.orderBy(asc(dataDisk.slot))
			.all()
			.map(rowOf);
	}

	get(slot: DataSlot): DataDiskRow | null {
		const row = this.db
			.select()
			.from(dataDisk)
			.where(eq(dataDisk.slot, slot))
			.get();
		return row ? rowOf(row) : null;
	}

	/**
	 * On disk before anything is done to the drive: a power cut does not take it back. `more`: what is known already, for a disk that is
	 * connected, in the same write, or a cut leaves a disk that is ready as one whose set-up was not finished.
	 */
	add(row: NewDataDisk, more: DataDiskPatch = {}): void {
		durably(this.db, () =>
			this.db
				.insert(dataDisk)
				.values({ ...row, ...more })
				.run(),
		);
	}

	update(slot: DataSlot, patch: DataDiskPatch): void {
		this.db.update(dataDisk).set(patch).where(eq(dataDisk.slot, slot)).run();
	}

	/**
	 * The same, for what a unit on the system is about to say too: on disk before the unit is. Without it a power cut can leave the unit
	 * and take back the row, and the two then name different file systems.
	 */
	updateDurably(slot: DataSlot, patch: DataDiskPatch): void {
		durably(this.db, () => this.update(slot, patch));
	}

	/**
	 * The places neod's own rows have something of this disk at, whether it is on the list or not: apps' data first, for that is what waits
	 * for it. Empty when nothing names it.
	 */
	placesOf(diskId: string): DataSlot[] {
		const { target } = readDropSettings(this.db);
		const named = [
			...[stackData, stackDataPlace, stackDataOld].flatMap((t) =>
				this.db
					.select({ place: t.place })
					.from(t)
					.where(eq(t.disk, diskId))
					.all()
					.map((r) => r.place),
			),
			...(target.kind === "disk" && target.diskId === diskId
				? [target.disk]
				: []),
			...this.db
				.select({ place: dataDiskKey.slot })
				.from(dataDiskKey)
				.where(eq(dataDiskKey.diskId, diskId))
				.all()
				.map((r) => r.place),
		];
		return [...new Set(named.flatMap((p) => DataSlot.safeParse(p).data ?? []))];
	}

	remove(slot: DataSlot): void {
		this.db.delete(dataDisk).where(eq(dataDisk.slot, slot)).run();
		this.keyOpen(slot);
	}

	/** When the owner said that the recovery key of this disk is written down; null while nobody did. */
	keyWrittenAt({ slot, diskId }: DiskAt): number | null {
		return (
			this.db
				.select()
				.from(dataDiskKey)
				.where(and(eq(dataDiskKey.slot, slot), eq(dataDiskKey.diskId, diskId)))
				.get()?.confirmedAt ?? null
		);
	}

	keyWritten({ slot, diskId }: DiskAt, at: number, by: string): void {
		const said = { diskId, confirmedAt: at, confirmedBy: by };
		this.db
			.insert(dataDiskKey)
			.values({ slot, ...said })
			.onConflictDoUpdate({ target: dataDiskKey.slot, set: said })
			.run();
	}

	/** Nobody has said so (any more): the disk has another key now, or the owner took it back. */
	keyOpen(slot: DataSlot): void {
		this.db.delete(dataDiskKey).where(eq(dataDiskKey.slot, slot)).run();
	}
}
