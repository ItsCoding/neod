import { randomBytes } from "node:crypto";
import {
	type DataSlot,
	StackDataId,
	StackDataKind,
	StackDataOld,
	StackDataPlace,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import { durably } from "../../db/durably.js";
import type { Db } from "../../db/open.js";
import {
	stack,
	stackData,
	stackDataOld,
	stackDataPlace,
} from "../../db/schema.js";
import { DataDiskStore } from "../../disk/data-disks/store.js";

// The rows about where apps' data lies. No rules here: those are in `placing.ts` (a deploy), `move.ts` (a move) and `service.ts`.

/** Where neod has put one piece of an app's data. A piece without one is where the compose file puts it. */
export interface PlacedRow {
	stackId: string;
	item: StackDataId;
	kind: StackDataKind;
	key: string;
	place: StackDataPlace;
	/** The id of the data disk; null on the system disk. */
	disk: string | null;
	/** The Docker volume it is; null: as the compose file has it. */
	volume: string | null;
	/** Its folder on the data disk; null on the system disk. */
	path: string | null;
	at: number;
}

/** A copy no app uses any more. */
export interface OldRow extends Omit<PlacedRow, "at"> {
	id: string;
	stackName: string;
	bytes: number | null;
	at: number;
	why: StackDataOld["why"];
	ran: StackDataOld["ran"];
	/** It is all of the data: the app's own, or a copy that was compared to the end. Null where nobody wrote that down. */
	whole: boolean | null;
}

const toPlaced = (r: typeof stackData.$inferSelect): PlacedRow => ({
	...r,
	item: StackDataId.parse(r.item),
	kind: StackDataKind.parse(r.kind),
	place: StackDataPlace.parse(r.place),
});
const toOld = (r: typeof stackDataOld.$inferSelect): OldRow => ({
	...r,
	item: StackDataId.parse(r.item),
	kind: StackDataKind.parse(r.kind),
	place: StackDataPlace.parse(r.place),
	why: StackDataOld.shape.why.parse(r.why),
	ran: StackDataOld.shape.ran.parse(r.ran),
});

/** A place, and which disk that was. */
export interface OnDisk {
	place: StackDataPlace;
	disk: string | null;
}

export const newOldId = (): string => randomBytes(6).toString("hex");

export class StackDataStore {
	private readonly disks: DataDiskStore;

	constructor(private readonly db: Db) {
		this.disks = new DataDiskStore(db);
	}

	/** The id of the disk neod has at this place now; null on the system disk and where it has none. */
	diskAt(place: StackDataPlace): string | null {
		return place === "system" ? null : (this.disks.get(place)?.diskId ?? null);
	}

	/**
	 * Why the disk this lies on is not the one neod has at its place, or null. A disk that was forgotten leaves its place free, and the next
	 * one that is set up may get it. Every use of a place asks this first: what lies on the disk before counts as away.
	 */
	notHere({ place, disk }: OnDisk): string | null {
		if (place === "system") return null;
		const now = this.diskAt(place);
		if (now === disk && now !== null) return null;
		const why =
			now === null
				? `neod has no disk at the place ${place} now`
				: `Another disk is at the place ${place} now, not the one the data is on`;
		// forgotten and connected again while its place was taken: Docker's volumes name the place, so the disk has to go back there
		const is = this.disks.list().find((r) => r.diskId === disk);
		if (!is) return why;
		const forget = (slot: string) => `sudo neo disks forget ${slot}`;
		// apps that have data on it where it is now would call it back there each time
		const others = this.appsOn(is.slot).map((n) => n.replace(/^stack /, ""));
		const start =
			others.length === 0
				? "take"
				: `first move the data of ${others.join(", ")} to the system disk (its Storage tab): that lies on the same disk and is looked for at ${is.slot}. Then take`;
		return now === null
			? `${why}. The one with the data is ${is.name}, and it is at ${is.slot} now. To bring it back to ${place}, ${start} it off the list (${forget(is.slot)}; the files stay on it) and set it up again, with its files kept`
			: `${why}. That one is ${is.name}, and it is at ${is.slot} now. To bring it back to ${place}, ${start} both off the list (${forget(is.slot)}, then ${forget(place)}; the files stay on them) and set up ${is.name} first, with its files kept`;
	}

	/** The same for one of Docker's volumes; null for one neod has not placed. */
	volumeNotHere(volume: string): string | null {
		const row = this.allRows().find((r) => r.volume === volume);
		return row ? this.notHere(row) : null;
	}

	private isAt(slot: DataSlot, r: OnDisk): boolean {
		// where neod has no disk nobody can tell them apart
		return r.place === slot && (this.diskAt(slot) ?? r.disk) === r.disk;
	}

	/** Where new data of the app goes. */
	place(stackId: string): StackDataPlace {
		return this.newData(stackId).place;
	}

	newData(stackId: string): OnDisk {
		const row = this.db
			.select()
			.from(stackDataPlace)
			.where(eq(stackDataPlace.stackId, stackId))
			.get();
		return row
			? { place: StackDataPlace.parse(row.place), disk: row.disk }
			: { place: "system", disk: null };
	}

	setPlace(stackId: string, place: StackDataPlace): void {
		const disk = this.diskAt(place);
		if (place === "system")
			this.db
				.delete(stackDataPlace)
				.where(eq(stackDataPlace.stackId, stackId))
				.run();
		else
			this.db
				.insert(stackDataPlace)
				.values({ stackId, place, disk })
				.onConflictDoUpdate({
					target: stackDataPlace.stackId,
					set: { place, disk },
				})
				.run();
	}

	rows(stackId: string): PlacedRow[] {
		return this.db
			.select()
			.from(stackData)
			.where(eq(stackData.stackId, stackId))
			.all()
			.map(toPlaced);
	}

	allRows(): PlacedRow[] {
		return this.db.select().from(stackData).all().map(toPlaced);
	}

	put(row: PlacedRow): void {
		const { stackId, item, ...set } = row;
		this.db
			.insert(stackData)
			.values(row)
			.onConflictDoUpdate({
				target: [stackData.stackId, stackData.item],
				set,
			})
			.run();
	}

	drop(stackId: string, item: StackDataId): void {
		this.db
			.delete(stackData)
			.where(and(eq(stackData.stackId, stackId), eq(stackData.item, item)))
			.run();
	}

	olds(): OldRow[] {
		return this.db
			.select()
			.from(stackDataOld)
			.orderBy(stackDataOld.at, stackDataOld.key)
			.all()
			.map(toOld);
	}

	old(id: string): OldRow | null {
		const row = this.db
			.select()
			.from(stackDataOld)
			.where(eq(stackDataOld.id, id))
			.get();
		return row ? toOld(row) : null;
	}

	putOld(row: OldRow): void {
		this.db.insert(stackDataOld).values(row).onConflictDoNothing().run();
	}

	dropOld(id: string): void {
		this.db.delete(stackDataOld).where(eq(stackDataOld.id, id)).run();
	}

	/** Several changes that count together or not at all, on the disk before this returns. */
	together(work: () => void): void {
		durably(this.db, () => this.db.transaction(() => work()));
	}

	/** Every Docker volume neod has a row for, used or old. */
	knownVolumes(): Set<string> {
		return new Set(
			[...this.allRows(), ...this.olds()].flatMap((r) =>
				r.volume === null ? [] : [r.volume],
			),
		);
	}

	/** What of an app neod has put somewhere itself. */
	placedItems(stackId: string): Set<StackDataId> {
		return new Set(
			this.rows(stackId).flatMap((r) => (r.volume !== null ? [r.item] : [])),
		);
	}

	/** The apps with data on the disk at `slot`, on or off, by the name the owner knows. */
	appsOn(slot: DataSlot): string[] {
		const names = this.db
			.select({
				name: stack.name,
				disk: stackData.disk,
			})
			.from(stackData)
			.innerJoin(stack, eq(stack.id, stackData.stackId))
			.where(eq(stackData.place, slot))
			.orderBy(stack.name)
			.all()
			.filter((r) => this.isAt(slot, { place: slot, disk: r.disk }))
			.map((s) => `stack ${s.name}`);
		return [...new Set(names)];
	}

	/** The ids of the stacks with data on the disk at `slot`, or whose new data goes there. */
	stacksOn(slot: DataSlot): Set<string> {
		return new Set([
			...this.allRows()
				.filter((r) => this.isAt(slot, r))
				.map((r) => r.stackId),
			...this.db
				.select()
				.from(stackDataPlace)
				.where(eq(stackDataPlace.place, slot))
				.all()
				.filter((r) => this.isAt(slot, { place: slot, disk: r.disk }))
				.map((r) => r.stackId),
		]);
	}

	/** The app is gone. What was not deleted with it is on the list of old copies by then. */
	forget(stackId: string): void {
		this.setPlace(stackId, "system");
		this.db.delete(stackData).where(eq(stackData.stackId, stackId)).run();
	}
}
