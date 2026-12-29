import { eq } from "drizzle-orm";
import type { z } from "zod";
import { durably } from "../db/durably.js";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

/**
 * What a job that moves something writes down before each step that a cut would leave half done: one note for each job, on the disk before
 * `put` returns. Whoever finds a note after a restart looks at how things are and settles by that; the note only says what there is to
 * look for.
 */
export class MoveNotes<T extends { jobId: string }> {
	constructor(
		private readonly db: Db,
		private readonly clock: () => number,
		/** The setting the notes are kept in. */
		private readonly key: string,
		private readonly shape: z.ZodType<T>,
	) {}

	/** One that cannot be read is left out here and kept by `write`. */
	list(): T[] {
		return this.raw().flatMap((value) => {
			const note = this.shape.safeParse(value);
			return note.success ? [note.data] : [];
		});
	}

	/** The ones that cannot be read: another version of neod wrote them, and what they are about is not over. */
	unreadable(): Record<string, unknown>[] {
		return this.raw().flatMap((value) =>
			typeof value === "object" &&
			value !== null &&
			!this.shape.safeParse(value).success
				? [value as Record<string, unknown>]
				: [],
		);
	}

	put(note: T): void {
		this.write([...this.others(note.jobId), this.shape.parse(note)]);
	}

	drop(jobId: string): void {
		this.write(this.others(jobId));
	}

	private raw(): unknown[] {
		const row = this.db
			.select()
			.from(setting)
			.where(eq(setting.key, this.key))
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
				.values({ key: this.key, value, updatedAt })
				.onConflictDoUpdate({ target: setting.key, set: { value, updatedAt } })
				.run(),
		);
	}
}
