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

// The rows about where apps' data lies. No rules here: those are in `placing.ts` (a deploy), `move.ts` (a move) and `service.ts`.

/** Where neod has put one piece of an app's data. A piece without one is where the compose file puts it. */
export interface PlacedRow {
	stackId: string;
	item: StackDataId;
	kind: StackDataKind;
	key: string;
	place: StackDataPlace;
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
});

export const newOldId = (): string => randomBytes(6).toString("hex");

export class StackDataStore {
	constructor(private readonly db: Db) {}

	/** Where new data of the app goes. */
	place(stackId: string): StackDataPlace {
		const row = this.db
			.select()
			.from(stackDataPlace)
			.where(eq(stackDataPlace.stackId, stackId))
			.get();
		return row ? StackDataPlace.parse(row.place) : "system";
	}

	setPlace(stackId: string, place: StackDataPlace): void {
		if (place === "system")
			this.db
				.delete(stackDataPlace)
				.where(eq(stackDataPlace.stackId, stackId))
				.run();
		else
			this.db
				.insert(stackDataPlace)
				.values({ stackId, place })
				.onConflictDoUpdate({
					target: stackDataPlace.stackId,
					set: { place },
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
		return this.db
			.selectDistinct({ name: stack.name })
			.from(stackData)
			.innerJoin(stack, eq(stack.id, stackData.stackId))
			.where(eq(stackData.place, slot))
			.orderBy(stack.name)
			.all()
			.map((s) => `stack ${s.name}`);
	}

	/** The ids of the stacks with data on the disk at `slot`, or whose new data goes there. */
	stacksOn(slot: DataSlot): Set<string> {
		return new Set([
			...this.allRows()
				.filter((r) => r.place === slot)
				.map((r) => r.stackId),
			...this.db
				.select()
				.from(stackDataPlace)
				.where(eq(stackDataPlace.place, slot))
				.all()
				.map((r) => r.stackId),
		]);
	}

	/** The app is gone. What was not deleted with it is on the list of old copies by then. */
	forget(stackId: string): void {
		this.setPlace(stackId, "system");
		this.db.delete(stackData).where(eq(stackData.stackId, stackId)).run();
	}
}
