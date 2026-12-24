import {
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	writeSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { and, eq, gt } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { memorySession, setting } from "../db/schema.js";
import { MemoryLater } from "./errors.js";
import { type MemoryLocations, PlaceState } from "./location.js";
import type { RawStore } from "./raw-store.js";
import type { Removal } from "./remove.js";

// A restore of neod brings an older database back. The conversations lived on: on the NAS, or in neod's folder. What holds
// then (the owner's rule): only what is missing is put back, a file that is there is never written over, and what was
// deleted since the backup stays deleted.
//
// Kept beside the list of decisions, in the folder no backup holds: where the conversations are (the restored database may
// name an older place, or old places to clean), how many writes there were (a database with fewer is an older one), and
// whether a restore is still to be done with. Receiving, moving and the keep rounds wait for that.

const STATE_FILE = "state.json";
const WRITES = "memory.writes";

const Kept = z.strictObject({
	v: z.literal(1),
	place: PlaceState,
	writes: z.number().int().nonnegative(),
	/** A restore that is not done with; `listed`: the list of decisions was there to be trusted when it was seen. */
	restore: z.strictObject({ listed: z.boolean() }).optional(),
});
type Kept = z.infer<typeof Kept>;

type Log = (message: string, detail?: Record<string, unknown>) => void;

const code = (error: unknown) =>
	(error as NodeJS.ErrnoException).code ?? "unknown";

export function createKeptRecord(deps: {
	db: Db;
	/** The folder of the list of decisions. */
	dir: string;
	clock: () => number;
	log?: Log;
}) {
	const path = join(deps.dir, STATE_FILE);
	/** Null: none, or one that does not read. */
	const read = (): Kept | null => {
		try {
			return Kept.parse(JSON.parse(readFileSync(path, "utf8")));
		} catch {
			return null;
		}
	};
	const write = (next: Kept) => {
		mkdirSync(deps.dir, { recursive: true, mode: 0o700 });
		const part = `${path}.next`;
		const handle = openSync(part, "w", 0o600);
		try {
			writeSync(handle, JSON.stringify(Kept.parse(next)));
			fsyncSync(handle);
		} finally {
			closeSync(handle);
		}
		renameSync(part, path);
	};
	const writes = (): number => {
		const value = deps.db
			.select()
			.from(setting)
			.where(eq(setting.key, WRITES))
			.get()?.value;
		return typeof value === "number" ? value : 0;
	};
	const setWrites = (value: number) => {
		const now = deps.clock();
		deps.db
			.insert(setting)
			.values({ key: WRITES, value, updatedAt: now })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: now },
			})
			.run();
	};
	const change = (patch: Partial<Kept> & Pick<Kept, "place">) =>
		write({ v: 1, writes: writes(), ...read(), ...patch });

	return {
		read,
		change,
		writes,
		setWrites,
		/** For `LocationDeps.saving`. */
		placeSaved: (place: PlaceState) => change({ place }),
		/** For `RawStoreDeps.written`. */
		written: (place: () => PlaceState) => ({
			count: () => setWrites(writes() + 1),
			keep() {
				try {
					change({ place: place(), writes: writes() });
				} catch (error) {
					// the rows are stored; a restore to a backup of this moment would not be noticed
					deps.log?.("memory: a write could not be noted", {
						code: code(error),
					});
				}
			},
		}),
	};
}

export type KeptRecord = ReturnType<typeof createKeptRecord>;

export interface AfterRestore {
	/** A restore is not done with: nothing is received, moved or removed by age. */
	pending(): boolean;
	/** Does what can be done now; true when nothing is left. Never throws. One run at a time. */
	run(): Promise<boolean>;
}

export function createAfterRestore(deps: {
	db: Db;
	record: KeptRecord;
	places: MemoryLocations;
	raw: () => Pick<RawStore, "takeBack">;
	/** Where a restore leaves the backup's copy of the conversations (`memoryDirs().restored`). */
	restoredDir: string;
	/** Whether the list of decisions is there and can be read. */
	listed: boolean;
	log?: Log;
}): AfterRestore & { follow(removal: Pick<Removal, "onRemove">): void } {
	const { db, record, places, restoredDir } = deps;

	const hasCopy = () => {
		try {
			return readdirSync(restoredDir).length > 0;
		} catch {
			return false;
		}
	};

	/** Before anything looks at a place: was the database put back, and where are the conversations? */
	function detect(): { listed: boolean } | undefined {
		const kept = record.read();
		const writes = record.writes();
		const older = kept ? kept.writes > writes : writes > 0;
		const restored = older || (!kept?.restore && hasCopy());
		if (kept) {
			// the record is written with every change of the database, so it differs only when the database was put back
			if (JSON.stringify(kept.place) !== JSON.stringify(places.state()))
				places.save(kept.place);
		} else {
			// without a record, a move or a clean-up that the database names may be an old one: its files are left alone
			const state = places.state();
			if (state.moving || state.leftover) places.save({ at: state.at });
		}
		if (!restored) return kept?.restore;
		const restore = {
			listed: (kept?.restore?.listed ?? true) && deps.listed,
		};
		record.setWrites(Math.max(writes, kept?.writes ?? 0));
		record.change({
			place: places.state(),
			writes: record.writes(),
			restore,
		});
		return restore;
	}

	const failed = (error: unknown) => {
		// the code only: a message may name a path
		if (!(error instanceof MemoryLater))
			deps.log?.("memory: the restore could not be finished", {
				code: code(error),
			});
		return false;
	};
	/** "unknown": the start could not tell (the record could not be written, say); it is asked again. */
	let open: { listed: boolean } | "unknown" | undefined;
	try {
		open = detect();
	} catch (error) {
		failed(error);
		open = "unknown";
	}

	async function finish(): Promise<boolean> {
		try {
			if (open === "unknown") open = detect();
		} catch (error) {
			return failed(error);
		}
		if (!open) return true;
		const onNas = places.state().at.location === "nas";
		// Without the list, a file that the NAS lacks may be one that was deleted: the NAS is then all that knows. On neod's
		// own disk the backup is all there is.
		const copy = open.listed || !onNas ? restoredDir : null;
		try {
			const sessions = db
				.select({ id: memorySession.id, projectId: memorySession.projectId })
				.from(memorySession)
				.all();
			for (const session of sessions) {
				const found = await deps.raw().takeBack(session, copy);
				if (found === "missing" && !open.listed && onNas)
					db.delete(memorySession)
						.where(
							and(eq(memorySession.id, session.id), gt(memorySession.rows, 0)),
						)
						.run();
			}
			// the backup still has it; here it would hold what is deleted from now on
			await rm(restoredDir, { recursive: true, force: true });
			record.change({ place: places.state(), restore: undefined });
			open = undefined;
			return true;
		} catch (error) {
			return failed(error);
		}
	}

	let running: Promise<boolean> | null = null;
	return {
		pending: () => open !== undefined,
		run() {
			running ??= finish().finally(() => {
				running = null;
			});
			return running;
		},
		follow(removal) {
			// what is deleted while this is open goes from the backup's copy too
			removal.onRemove(async ({ projects, sessions }) => {
				for (const project of projects)
					await rm(join(restoredDir, project), {
						recursive: true,
						force: true,
					});
				for (const { id, projectId } of sessions)
					await rm(join(restoredDir, projectId, `${id}.mem`), { force: true });
			});
		},
	};
}
