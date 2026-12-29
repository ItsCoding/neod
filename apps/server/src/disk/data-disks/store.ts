import { DataSlot } from "@neo/shared";
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { dataDisk, dataDiskKey } from "../../db/schema.js";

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

	add(row: NewDataDisk): void {
		this.db.insert(dataDisk).values(row).run();
	}

	update(slot: DataSlot, patch: DataDiskPatch): void {
		this.db.update(dataDisk).set(patch).where(eq(dataDisk.slot, slot)).run();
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
