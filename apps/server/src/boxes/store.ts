import { type BoxColor, BoxName, Color } from "@neo/shared";
import { eq, lt, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { box, boxAdoption } from "../db/schema.js";

// Persistence of the boxes (`box`) and of the one-time offers to add one (`box_adoption`). Nothing secret is here: the private
// keys of a box are in the secret store, and an adoption keeps only the hash of its secret.

export type StoredBox = typeof box.$inferSelect;
export type StoredAdoption = typeof boxAdoption.$inferSelect;

export type AdoptionStored =
	"waiting" | "installing" | "connecting" | "done" | "failed";

/** Adoptions that ended are kept this long, then forgotten. */
export const ADOPTION_KEPT_MS = 24 * 3_600_000;

/**
 * A row as it is read back: names and colours go out as data (lists, audit, terminal tabs), so they are checked again. One that
 * no way in would have taken is replaced: the id for a name, gray for a colour.
 */
const checked = (row: StoredBox): StoredBox => ({
	...row,
	name: BoxName.safeParse(row.name).success ? row.name : row.id,
	color: Color.safeParse(row.color).success ? row.color : "gray",
});

export class BoxStore {
	constructor(private readonly db: Db) {}

	// ---- boxes ----

	list(): StoredBox[] {
		return this.db
			.select()
			.from(box)
			.orderBy(box.createdAt, box.id)
			.all()
			.map(checked);
	}

	get(id: string): StoredBox | undefined {
		const row = this.db.select().from(box).where(eq(box.id, id)).get();
		return row && checked(row);
	}

	byMachineId(machineId: string): StoredBox | undefined {
		const row = this.db
			.select()
			.from(box)
			.where(eq(box.machineId, machineId))
			.get();
		return row && checked(row);
	}

	/** Whether a name is taken by a box, whatever its case, leaving out `except` (a rename keeps its own name). */
	nameTaken(name: string, except?: string): boolean {
		const row = this.db
			.select({ id: box.id })
			.from(box)
			.where(sql`${box.name} = ${name} COLLATE NOCASE`)
			.get();
		return row !== undefined && row.id !== except;
	}

	insert(row: StoredBox): void {
		this.db.insert(box).values(row).run();
	}

	update(
		id: string,
		set: Partial<
			Pick<
				StoredBox,
				"name" | "color" | "mac" | "release" | "terminalEnabled" | "lastSeenAt"
			>
		>,
	): void {
		if (Object.keys(set).length === 0) return;
		this.db.update(box).set(set).where(eq(box.id, id)).run();
	}

	delete(id: string): void {
		this.db.delete(box).where(eq(box.id, id)).run();
	}

	// ---- adoptions ----

	insertAdoption(row: {
		id: string;
		secretHash: string;
		expiresAt: number;
		name: string;
		color: BoxColor;
		controlPublic: string;
		terminalPublic: string;
		releaseFile: string;
		releaseSha256: string;
		script: string;
		createdAt: number;
	}): void {
		this.db.insert(boxAdoption).values(row).run();
	}

	adoption(id: string): StoredAdoption | undefined {
		return this.db
			.select()
			.from(boxAdoption)
			.where(eq(boxAdoption.id, id))
			.get();
	}

	adoptions(): StoredAdoption[] {
		return this.db.select().from(boxAdoption).all();
	}

	setAdoption(
		id: string,
		state: AdoptionStored,
		extra: { failure?: string | null; usedAt?: number } = {},
	): void {
		this.db
			.update(boxAdoption)
			.set({
				state,
				...(extra.failure !== undefined ? { failure: extra.failure } : {}),
				...(extra.usedAt !== undefined ? { usedAt: extra.usedAt } : {}),
			})
			.where(eq(boxAdoption.id, id))
			.run();
	}

	deleteAdoption(id: string): void {
		this.db.delete(boxAdoption).where(eq(boxAdoption.id, id)).run();
	}

	/** Forgets adoptions that ended or ran out more than `ADOPTION_KEPT_MS` ago; returns their ids. */
	pruneAdoptions(now: number): string[] {
		const old = this.db
			.select({ id: boxAdoption.id })
			.from(boxAdoption)
			.where(lt(boxAdoption.expiresAt, now - ADOPTION_KEPT_MS))
			.all()
			.map((r) => r.id);
		for (const id of old) this.deleteAdoption(id);
		return old;
	}
}
