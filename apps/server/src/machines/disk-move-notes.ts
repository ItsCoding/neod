import { DiskTarget, DomainName, MachineUuid, VmPoolName } from "@neo/shared";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { MoveNotes } from "../jobs/move-notes.js";

// What a move of a machine's disk writes down before each step that a cut would leave half done. Whoever finds a note after a restart
// asks libvirt which file the machine names now, and settles by that: the note only says what there is to look for.

export const DiskMoveNote = z.object({
	jobId: z.string(),
	name: DomainName,
	uuid: MachineUuid,
	target: DiskTarget,
	/** The file the machine was on. `pool` and `volume` are null for one in a folder neod does not keep. */
	from: z.object({
		path: z.string(),
		pool: VmPoolName.nullable(),
		volume: z.string().nullable(),
		format: z.enum(["qcow2", "raw"]),
	}),
	/** The new file; null until its name is chosen. */
	to: z
		.object({
			pool: VmPoolName,
			volume: z.string(),
			/** The move made it. A file of that name that is not empty and was not made by it is somebody else's. */
			made: z.boolean(),
		})
		.nullable(),
	/** The machine ran and was shut down for this: it is to run again. */
	start: z.boolean(),
	since: z.number(),
});
export type DiskMoveNote = z.infer<typeof DiskMoveNote>;

export class DiskMoveNotes extends MoveNotes<DiskMoveNote> {
	constructor(db: Db, clock: () => number) {
		super(db, clock, "machines.disk_moves", DiskMoveNote);
	}
}
