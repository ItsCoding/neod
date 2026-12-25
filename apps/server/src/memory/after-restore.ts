import {
	closeSync,
	existsSync,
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
import { type AttentionItem, MemoryId, NeoError } from "@neo/shared";
import { and, eq, gt } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { memorySession, setting } from "../db/schema.js";
import { MemoryLater } from "./errors.js";
import { type MemoryLocations, PlaceState } from "./location.js";
import type { RawStore } from "./raw-store.js";
import type { Removal } from "./remove.js";

// A restore of neod brings an older database back. The conversations lived on: on the NAS, or in neod's folder. What holds
// then (the owner's rules): only what is missing is put back, a file that is there is never written over, and what was
// deleted since the backup stays deleted. Without the list of deletions neod cannot tell what that was: then it asks the
// owner once whether to put back what is missing, and takes no row out before the answer. The keep time of the backup comes
// back with the database: nothing goes by age until the owner has confirmed it.
//
// Kept beside the list of decisions, in the folder no backup holds: where the conversations are (the restored database may
// name an older place, or old places to clean), how many writes there were (a database with fewer is an older one), and
// what of a restore is still open. Receiving and moving wait for the files.

const STATE_FILE = "state.json";
const WRITES = "memory.writes";

const Restore = z.strictObject({
	/** The list of decisions was there to be trusted when the restore was seen. */
	listed: z.boolean(),
	/** The owner's answer to "put back the conversations from the backup?", once given. */
	putBack: z.boolean().optional(),
});
type Restore = z.infer<typeof Restore>;

const Kept = z.strictObject({
	v: z.literal(1),
	place: PlaceState,
	writes: z.number().int().nonnegative(),
	/** A restore whose files are not done with. */
	restore: Restore.optional(),
	/** A restore brought a keep time back that the owner has not confirmed. */
	keepHeld: z.literal(true).optional(),
	/** After a restore: listed conversations whose content is neither in its place nor in the backup. */
	lost: z.number().int().positive().optional(),
	/** When a restore was last seen: the owner is told for a while to look through the answers. */
	answersAt: z.number().int().nonnegative().optional(),
	/** The time of a restore after which the answers of computers with several connections have yet to start anew. */
	anew: z.number().int().nonnegative().optional(),
});
type Kept = z.infer<typeof Kept>;

/** How long after a restore Home says that the answers are to be looked through. */
export const ANSWERS_LOOK_MS = 14 * 24 * 3_600_000;

/** The lines of Memory under Attention on Home, with the one about the answers after a restore. */
export const withAnswersLine =
	(
		lines: () => AttentionItem[],
		restore: Pick<AfterRestore, "lookAtAnswers">,
	) =>
	(): AttentionItem[] => [
		...lines(),
		...(restore.lookAtAnswers()
			? [
					{
						id: "memory-restore-answers",
						level: "warn" as const,
						title: "Memory was restored: look through the answers",
						detail:
							"A Yes can be back that was taken back after the backup. A computer that is connected again says its No and “Only facts” again by itself; one that is gone cannot. A computer that was connected more than once sends only what is written from the restore on.",
						href: "/memory/computers",
					},
				]
			: []),
	];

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
		/** A change that a restore of an older backup would lose: rows stored, the keep time. */
		written: (place: () => PlaceState) => ({
			count: () => setWrites(writes() + 1),
			note() {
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
	/** The files of a restore are not done with: nothing is received or moved, and nothing goes by age. */
	pending(): boolean;
	/** Does what can be done now; true when nothing is left. Never throws. One run at a time. */
	run(): Promise<boolean>;
	/** The owner is to be asked whether to put back the conversations of the backup. */
	asking(): boolean;
	/** The owner's answer; `run` then does it. Throws `NeoError` CONFLICT when nothing is asked. */
	answer(putBack: boolean): void;
	/** Nothing goes by age until the owner has confirmed the keep time that came back. */
	keepHeld(): boolean;
	/** How many listed conversations the restore left without their content; told until `confirmKeep`. */
	lost(): number;
	confirmKeep(): void;
	/** A restore was seen lately: an older database can hold a Yes that was taken back since. */
	lookAtAnswers(): boolean;
}

export function createAfterRestore(deps: {
	db: Db;
	record: KeptRecord;
	places: MemoryLocations;
	raw: () => Pick<RawStore, "takeBack" | "putBackUnknown">;
	/** What was deleted for good: it does not come back from the backup's copy. */
	deleted: () => { projects: Set<string>; sessions: Set<string> };
	/** Where a restore leaves the backup's copy of the conversations (`memoryDirs().restored`). */
	restoredDir: string;
	/** Whether the list of decisions is there and can be read. */
	listed: boolean;
	clock: () => number;
	log?: Log;
}): AfterRestore & {
	follow(removal: Pick<Removal, "onRemove" | "tell">): void;
	/** Runs `then` with the time of a restore, once: now where one was seen, else when one is. */
	onRestore(then: (at: number) => void): void;
} {
	const { db, record, places, restoredDir } = deps;

	// neod's own from the start: the root swap of a restore would make a missing one root's, and neod could not read it
	try {
		mkdirSync(restoredDir, { recursive: true, mode: 0o700 });
	} catch (error) {
		deps.log?.("memory: the folder for a restore could not be made", {
			code: code(error),
		});
	}

	const copied = () => {
		try {
			return readdirSync(restoredDir);
		} catch (error) {
			if (code(error) !== "ENOENT")
				deps.log?.("memory: the backup's copy could not be read", {
					code: code(error),
				});
			return [];
		}
	};
	const hasCopy = () => copied().length > 0;

	let keepHeld = false;

	/** Before anything looks at a place: was the database put back, and where are the conversations? */
	function detect(): Restore | undefined {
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
		keepHeld = restored || kept?.keepHeld === true;
		if (!restored) return kept?.restore;
		// a restore on top of one that is still open: asked anew
		const restore = {
			listed: (kept?.restore?.listed ?? true) && deps.listed,
		};
		record.setWrites(Math.max(writes, kept?.writes ?? 0));
		record.change({
			place: places.state(),
			writes: record.writes(),
			restore,
			keepHeld: true,
			answersAt: deps.clock(),
			anew: deps.clock(),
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
	let open: Restore | "unknown" | undefined;
	try {
		open = detect();
	} catch (error) {
		failed(error);
		open = "unknown";
	}
	let asking = false;

	let restart: ((at: number) => void) | undefined;
	/** Throws what `restart` throws; the mark stays then, so it is done the next time. */
	const startAnew = () => {
		const at = record.read()?.anew;
		if (at === undefined || !restart) return;
		restart(at);
		record.change({ place: places.state(), anew: undefined });
	};

	const inCopy = (session: { id: string; projectId: string }) =>
		existsSync(join(restoredDir, session.projectId, `${session.id}.mem`));

	/**
	 * The files of the backup's copy that no row knows (a session begun while the backup ran, say): put where nothing has
	 * their name, so that clearing the copy takes nothing with it that neod would not know again.
	 */
	async function putBackStrangers(known: Set<string>) {
		const deleted = deps.deleted();
		for (const project of copied()) {
			if (!MemoryId.safeParse(project).success || deleted.projects.has(project))
				continue;
			let names: string[];
			try {
				names = readdirSync(join(restoredDir, project));
			} catch {
				continue;
			}
			for (const name of names) {
				const [, id] = /^([^.]+)\.mem$/.exec(name) ?? [];
				if (!id || !MemoryId.safeParse(id).success) continue;
				if (known.has(id) || deleted.sessions.has(id)) continue;
				await deps
					.raw()
					.putBackUnknown({ id, projectId: project }, restoredDir);
			}
		}
	}

	const heldRows = (id: string) =>
		db
			.select({ id: memorySession.id })
			.from(memorySession)
			.where(and(eq(memorySession.id, id), gt(memorySession.rows, 0)))
			.get() !== undefined;

	let heard: Pick<Removal, "tell"> | undefined;

	async function finish(): Promise<boolean> {
		try {
			if (open === "unknown") open = detect();
			startAnew();
			if (!open) return true;
			const { listed, putBack } = open;
			// without the list, what the place lacks may have been deleted: then only the owner says whether it comes back
			const copy = listed || putBack ? restoredDir : null;
			const sessions = db
				.select({ id: memorySession.id, projectId: memorySession.projectId })
				.from(memorySession)
				.all();
			const missing: typeof sessions = [];
			for (const session of sessions)
				if ((await deps.raw().takeBack(session, copy)) === "missing")
					missing.push(session);
			// answered meanwhile: once more, with the answer
			if (open.putBack !== putBack) return finish();
			if (!listed && putBack === undefined && missing.some(inCopy)) {
				asking = true;
				return false;
			}
			if (putBack === false) {
				const taken = missing.filter((session) => heldRows(session.id));
				// what else holds their text hears of it first
				if (taken.length) await heard?.tell({ projects: [], sessions: taken });
				for (const session of taken)
					db.delete(memorySession)
						.where(eq(memorySession.id, session.id))
						.run();
			}
			if (copy) await putBackStrangers(new Set(sessions.map((s) => s.id)));
			asking = false;
			// with No they left the list above
			const lost =
				putBack === false
					? 0
					: missing.filter(
							(session) => !inCopy(session) && heldRows(session.id),
						).length;
			// the backup still has it; here it would hold what is deleted from now on
			for (const name of copied())
				await rm(join(restoredDir, name), { recursive: true, force: true });
			record.change({
				place: places.state(),
				restore: undefined,
				lost: lost || undefined,
			});
			open = undefined;
			return true;
		} catch (error) {
			return failed(error);
		}
	}

	let running: Promise<boolean> | null = null;
	return {
		pending: () => open !== undefined,
		asking: () => asking,
		answer(putBack) {
			if (!asking || !open || open === "unknown")
				throw new NeoError("CONFLICT", "There is nothing to answer");
			const next = { ...open, putBack };
			record.change({ place: places.state(), restore: next });
			open = next;
			asking = false;
		},
		// while the start could not tell, nothing goes by age either
		keepHeld: () => keepHeld || open === "unknown",
		lost: () => record.read()?.lost ?? 0,
		lookAtAnswers() {
			const at = record.read()?.answersAt;
			return at !== undefined && deps.clock() - at < ANSWERS_LOOK_MS;
		},
		confirmKeep() {
			if (open)
				throw new NeoError(
					"CONFLICT",
					"The conversations are still being put back after a restore",
				);
			if (!keepHeld) return;
			record.change({
				place: places.state(),
				keepHeld: undefined,
				lost: undefined,
			});
			keepHeld = false;
		},
		run() {
			running ??= finish().finally(() => {
				running = null;
			});
			return running;
		},
		onRestore(then) {
			restart = then;
			try {
				startAnew();
			} catch (error) {
				failed(error);
			}
		},
		follow(removal) {
			heard = removal;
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
