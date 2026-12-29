import { DockerPlace, StackName } from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { durably } from "../../db/durably.js";
import type { Db } from "../../db/open.js";
import { setting } from "../../db/schema.js";

// What neod remembers about Docker's store. Where the store is, only the host says (`docker.store.status`): a note never decides that.
// It says what there is to finish after a cut, and what Docker had while it could still be asked.

const Id = z.string().max(100);

/** A move, from before Docker is stopped until its containers run again. */
export const MoveNote = z.object({
	jobId: z.string(),
	from: DockerPlace,
	to: DockerPlace,
	/** The containers there were, and which of them ran. */
	containers: z.array(
		z.object({
			id: Id,
			name: z.string(),
			/** Started with `--rm`: Docker removes it when it stops. */
			rm: z.boolean(),
		}),
	),
	running: z.array(Id),
	/** Those of them that failed or restarted already: started again, but no reason to take the move back. */
	shaky: z.array(Id),
	off: z.array(Id),
	images: z.array(Id),
	since: z.number(),
});
export type MoveNote = z.infer<typeof MoveNote>;

const Remake = z.array(z.object({ name: StackName, start: z.boolean() }));

const State = z.object({
	move: MoveNote.nullable().default(null),
	/** Containers that are to run once Docker does. */
	again: z.array(Id).default([]),
	/** A move ended and Docker did not come up: it is started again until it does. */
	start: z.boolean().default(false),
	/** A move left something unfinished that is still to be deleted. */
	tidy: z.boolean().default(false),
	/** Stacks whose containers are to be made again from their files, because their layers are gone. */
	remake: Remake.default([]),
	/** From before the host is told to go back to the system disk without the data disk, until Docker runs there. */
	leaving: z
		.object({ old: z.boolean(), remake: Remake })
		.nullable()
		.default(null),
	/** What the owner asked for at the server's own shell (`neo disks docker`), and what came of it. */
	wanted: z
		.object({
			to: DockerPlace,
			at: z.number(),
			answer: z.object({ ok: z.boolean(), said: z.string() }).nullable(),
		})
		.nullable()
		.default(null),
	/** What Docker had at the last look while its store was on a data disk. */
	seen: z
		.object({
			stacks: z.array(StackName),
			builtHere: z.array(z.string()),
			byHand: z.array(z.string()),
		})
		.nullable()
		.default(null),
});
export type State = z.infer<typeof State>;

const KEY = "docker.store";

export class DockerStoreNotes {
	constructor(
		private readonly db: Db,
		private readonly clock: () => number,
	) {}

	read(): State {
		const row = this.db
			.select()
			.from(setting)
			.where(eq(setting.key, KEY))
			.get();
		const state = State.safeParse(row?.value ?? {});
		return state.success ? state.data : State.parse({});
	}

	/** On the disk when it returns: what comes next relies on it. */
	change(over: Partial<State>): State {
		const value = State.parse({ ...this.read(), ...over });
		const updatedAt = this.clock();
		durably(this.db, () =>
			this.db
				.insert(setting)
				.values({ key: KEY, value, updatedAt })
				.onConflictDoUpdate({ target: setting.key, set: { value, updatedAt } })
				.run(),
		);
		return value;
	}
}
