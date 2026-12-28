import { DiskTarget, DomainName, MachineUuid, VmPoolName } from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { durably } from "../db/durably.js";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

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
	/**
	 * Written before the machine is given the new file. From then on that file may be the only one with what the machine wrote last, so
	 * no move removes it any more, however it ends.
	 */
	switched: z.boolean().default(false),
	/** What the new file looked like when it was found to be the same as the old one (`volumePicture`); null when that was not known. */
	picture: z.string().nullable().default(null),
	/** The move is done and said to be; only the machine could not be started yet, because its disk is not there. */
	done: z.boolean().default(false),
	since: z.number(),
});
export type DiskMoveNote = z.infer<typeof DiskMoveNote>;

const KEY = "machines.disk_moves";

export class DiskMoveNotes {
	constructor(
		private readonly db: Db,
		private readonly clock: () => number,
	) {}

	/** A move that is not over works on this file: nobody else removes it. */
	names(at: { pool: string; volume: string }): boolean {
		return this.list().some(({ from, to }) =>
			[from, to].some((f) => f?.pool === at.pool && f.volume === at.volume),
		);
	}

	/** One that cannot be read is left out here and kept by `write`. */
	list(): DiskMoveNote[] {
		return this.raw().flatMap((value) => {
			const note = DiskMoveNote.safeParse(value);
			return note.success ? [note.data] : [];
		});
	}

	put(note: DiskMoveNote): void {
		this.write([...this.others(note.jobId), DiskMoveNote.parse(note)]);
	}

	drop(jobId: string): void {
		this.write(this.others(jobId));
	}

	private raw(): unknown[] {
		const row = this.db
			.select()
			.from(setting)
			.where(eq(setting.key, KEY))
			.get();
		return Array.isArray(row?.value) ? row.value : [];
	}

	private others(jobId: string): unknown[] {
		return this.raw().filter(
			(value) => (value as { jobId?: unknown } | null)?.jobId !== jobId,
		);
	}

	private write(value: unknown[]): void {
		const updatedAt = this.clock();
		durably(this.db, () =>
			this.db
				.insert(setting)
				.values({ key: KEY, value, updatedAt })
				.onConflictDoUpdate({ target: setting.key, set: { value, updatedAt } })
				.run(),
		);
	}
}
