import type { OfflineMachines } from "@neo/host";
import { type BoxId, Machine } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { boxMachine } from "../db/schema.js";

// The last list of the machines of each box (`box_machine`), so that a box that is away, or was away when neod started, still shows
// what it had. What a box said is data: each machine is checked against its schema when it is read back, and one that does not fit is
// dropped.

export class BoxMachineStore implements OfflineMachines {
	constructor(
		private readonly db: Db,
		private readonly clock: () => number,
	) {}

	load(box: BoxId): Machine[] {
		const row = this.db
			.select()
			.from(boxMachine)
			.where(eq(boxMachine.boxId, box))
			.get();
		if (!row) return [];
		try {
			const parsed: unknown = JSON.parse(row.machines);
			if (!Array.isArray(parsed)) return [];
			return parsed.flatMap((item) => {
				const machine = Machine.safeParse(item);
				return machine.success ? [machine.data] : [];
			});
		} catch {
			return [];
		}
	}

	/** Whether a list of the box is stored (one that cannot be read does not count). */
	has(box: BoxId): boolean {
		const row = this.db
			.select()
			.from(boxMachine)
			.where(eq(boxMachine.boxId, box))
			.get();
		if (!row) return false;
		try {
			return Array.isArray(JSON.parse(row.machines));
		} catch {
			return false;
		}
	}

	save(box: BoxId, machines: Machine[]): void {
		const row = {
			boxId: box,
			machines: JSON.stringify(machines),
			seenAt: this.clock(),
		};
		this.db
			.insert(boxMachine)
			.values(row)
			.onConflictDoUpdate({
				target: boxMachine.boxId,
				set: { machines: row.machines, seenAt: row.seenAt },
			})
			.run();
	}

	forget(box: BoxId): void {
		this.db.delete(boxMachine).where(eq(boxMachine.boxId, box)).run();
	}
}
