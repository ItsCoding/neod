import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { MemoryDelete, MemoryId } from "@neo/shared";
import { and, eq, ne, not } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import {
	assistantMemory,
	memoryFact,
	memoryProject,
	memorySession,
} from "../db/schema.js";
import type { Activity } from "./activity/store.js";
import type { Devices } from "./devices.js";
import { MemoryLater } from "./errors.js";
import { dropFactRows, factAskedFor } from "./facts/store.js";
import type { Projects } from "./projects.js";
import type { RawStore } from "./raw-store.js";
import type { NoteStatus } from "./running/status.js";

// What the owner decided, by id, in a folder no backup holds: what was deleted, every answer taken back from Yes, blocks and
// their ends, removed computers. A restore brings an older database back; `applyDecisions` at the start makes the stricter
// of list and database hold again. Ids are never reused, so a record never ends. The list also says what a computer may
// not send again: a deleted conversation, by the id the computer gave it (no text).

const At = z.number().int().nonnegative();
/** A folder of a computer: the computer and the random id it made. */
const Folder = z.object({ device: MemoryId, folder: MemoryId });

export const Decision = z.discriminatedUnion("kind", [
	/** The list is complete from here on: written with the first computer, or when the owner confirmed. */
	z.object({ kind: z.literal("start"), at: At }),
	/** A whole project was deleted. */
	z.object({ kind: z.literal("project"), id: MemoryId, at: At }),
	/** One stored session was deleted; its project stays. `facts: "kept"`: by the keep time, which leaves facts alone. */
	z.object({
		kind: z.literal("session"),
		project: MemoryId,
		id: MemoryId,
		/** The computer, and its own id of the conversation: neod takes nothing of that one from it again. */
		device: MemoryId.optional(),
		external: MemoryId.optional(),
		at: At,
		facts: z.literal("kept").optional(),
	}),
	/**
	 * One fact was deleted for good, or (`wrong`) marked wrong. `marks`: keyed hashes it is known again by, so that it does
	 * not come back; no word of it.
	 */
	z.object({
		kind: z.enum(["fact", "wrong"]),
		id: MemoryId,
		at: At,
		marks: z.array(z.string().max(64)).max(8).optional(),
	}),
	/**
	 * A running note or a session's summary was deleted for good. `external`: the id its maker gave it, not taken again from
	 * `device`. `summaryOf`: a summary, and no older one of that session comes back.
	 */
	z.object({
		kind: z.literal("note"),
		id: MemoryId,
		device: MemoryId,
		external: MemoryId,
		summaryOf: MemoryId.optional(),
		at: At,
	}),
	/**
	 * A fact was taken out of use by the owner (`ended`), or stands again (`current`). `seen`: it came back because a newer one
	 * was marked wrong, and then counts as not confirmed.
	 */
	z.object({
		kind: z.enum(["ended", "current"]),
		id: MemoryId,
		at: At,
		seen: z.literal(true).optional(),
	}),
	/** A folder's answer left Yes, or became No or Only facts; `revision` as the answer row then had it. */
	z.object({
		kind: z.enum(["no", "facts", "later"]),
		project: MemoryId,
		...Folder.shape,
		revision: z.number().int().nonnegative(),
		at: At,
	}),
	/** A folder's No or Only facts said again, where a newer Yes of the same computer stands. */
	z.object({
		kind: z.literal("again"),
		answer: z.enum(["no", "facts"]),
		...Folder.shape,
		at: At,
	}),
	/** "No on all computers", with the folders that were in the project: they may sit elsewhere in an older database. */
	z.object({
		kind: z.literal("blocked"),
		project: MemoryId,
		folders: z.array(Folder),
		at: At,
	}),
	z.object({ kind: z.literal("unblocked"), project: MemoryId, at: At }),
	/** The owner's OK for a computer to see a project, given or taken back. */
	z.object({
		kind: z.enum(["granted", "ungranted"]),
		project: MemoryId,
		device: MemoryId,
		at: At,
	}),
	/** A computer's access was removed. */
	z.object({ kind: z.literal("removed"), device: MemoryId, at: At }),
	/** These connections were one computer by the id of its installation: a restore may not know all of them. */
	z.object({ kind: z.literal("linked"), devices: z.array(MemoryId), at: At }),
	/** Two connections are the same computer, or no longer, as the owner said. */
	z.object({
		kind: z.enum(["same", "notSame"]),
		device: MemoryId,
		as: MemoryId,
		at: At,
	}),
	/** The owner let the answer of `by` count for a folder of `device`, up to `level`; `unlifted`: it no longer does. */
	z.object({
		kind: z.literal("lifted"),
		...Folder.shape,
		by: MemoryId,
		level: z.union([z.literal(1), z.literal(2)]),
		at: At,
	}),
	z.object({
		kind: z.literal("unlifted"),
		...Folder.shape,
		by: MemoryId,
		at: At,
	}),
	/** What computers had reported by then was deleted, as `what` names it. */
	z.object({ kind: z.literal("activity"), what: MemoryDelete, at: At }),
	/** The counts of folders answered No were deleted. */
	z.object({ kind: z.literal("counts"), at: At }),
	/**
	 * The pages of a project whose data was deleted, made by then: what the owner chose for their own words, and the ids of
	 * the paragraphs they had taken over.
	 */
	z.object({
		kind: z.literal("pages"),
		project: MemoryId,
		keepMine: z.boolean(),
		takenToo: z.boolean(),
		taken: z.array(MemoryId),
		at: At,
	}),
]);
export type Decision = z.infer<typeof Decision>;

const FILE = "decisions.jsonl";

/** `missing`: no list, or one without a start; `damaged`: a line or the file could not be read or written. */
export type ListState = "ok" | "missing" | "damaged";

export interface DecisionLog {
	/**
	 * Writes the records to disk before returning: call it first, then act. Never throws; false (and the state `damaged`)
	 * when they could not be written.
	 */
	record(...decisions: Decision[]): boolean;
	/** What can be read of the list. */
	read(): { decisions: Decision[]; damaged: boolean; missing: boolean };
	state(): ListState;
	/** Whether this computer's conversation of this id was deleted: nothing of it is taken again. */
	gone(device: string, external: string): boolean;
	/**
	 * Whether one of these marks is of a deleted fact, or of one that is marked wrong. A deletion before `since` does not count:
	 * what the owner typed again afterwards is new.
	 */
	goneFact(marks: string[], since?: number): boolean;
	/** Whether this computer's note of this id was deleted: it is not taken again. */
	goneNote(device: string, external: string): boolean;
	/** Whether a summary of this session was deleted at `since` or later. */
	goneSummary(session: string, since: number): boolean;
	/**
	 * Writes the list anew with what can be read and a start mark, keeping a damaged one beside it. Throws when it cannot
	 * be written.
	 */
	begin(at: number): void;
}

export function createDecisionLog(
	dir: string,
	log?: (message: string, detail?: Record<string, unknown>) => void,
): DecisionLog {
	const path = join(dir, FILE);
	/** An empty file left when a record could not be written; even a full disk usually takes one. */
	const unwritten = `${path}.unwritten`;
	const code = (error: unknown) =>
		(error as NodeJS.ErrnoException).code ?? "unknown";

	const read: DecisionLog["read"] = () => {
		let text: string;
		try {
			text = readFileSync(path, "utf8");
		} catch (error) {
			const missing = code(error) === "ENOENT";
			return { decisions: [], damaged: !missing, missing };
		}
		const decisions: Decision[] = [];
		let damaged = existsSync(unwritten);
		for (const line of text.split("\n")) {
			if (line === "") continue;
			try {
				decisions.push(Decision.parse(JSON.parse(line)));
			} catch {
				damaged = true;
			}
		}
		return { decisions, damaged, missing: false };
	};

	/** `<computer> <its id>` of every deleted conversation: asked for with every delivery, so not read from the file. */
	const deleted = new Set<string>();
	/** `<computer> <its id>` of every deleted note, and by session when a summary of it was last deleted. */
	const notes = new Set<string>();
	const summaries = new Map<string, number>();
	/** The marks of deleted facts with when they were last deleted, and by fact those of the ones that are wrong. */
	const forgotten = new Map<string, number>();
	const wrong = new Map<string, string[]>();
	const remember = (list: Decision[]) => {
		for (const d of list)
			if (d.kind === "session") {
				if (d.device && d.external) deleted.add(`${d.device} ${d.external}`);
			} else if (d.kind === "note") {
				notes.add(`${d.device} ${d.external}`);
				if (d.summaryOf) summaries.set(d.summaryOf, d.at);
			} else if (d.kind === "fact")
				for (const mark of d.marks ?? []) forgotten.set(mark, d.at);
			else if (d.kind === "wrong") wrong.set(d.id, d.marks ?? []);
			else if (d.kind === "current") wrong.delete(d.id);
	};

	const stateOf = (): ListState => {
		const found = read();
		remember(found.decisions);
		if (found.damaged) return "damaged";
		return found.decisions.some((d) => d.kind === "start") ? "ok" : "missing";
	};
	let state = stateOf();

	const write = (file: string, flags: "a" | "w", text: string) => {
		const handle = openSync(file, flags, 0o600);
		try {
			writeSync(handle, text);
			fsyncSync(handle);
		} finally {
			closeSync(handle);
		}
	};
	// a newline before too: a line a crash cut off must not swallow this one
	const line = (decision: Decision) =>
		`\n${JSON.stringify(Decision.parse(decision))}\n`;

	return {
		read,
		state: () => state,
		gone: (device, external) => deleted.has(`${device} ${external}`),
		goneNote: (device, external) => notes.has(`${device} ${external}`),
		goneSummary: (session, since) => (summaries.get(session) ?? -1) >= since,
		goneFact(marks, since) {
			const deletedSince = (mark: string) =>
				(forgotten.get(mark) ?? -1) >= (since ?? 0);
			if (marks.some(deletedSince)) return true;
			const held = new Set([...wrong.values()].flat());
			return marks.some((mark) => held.has(mark));
		},
		record(...list) {
			try {
				const text = list.map(line).join("");
				mkdirSync(dir, { recursive: true, mode: 0o700 });
				write(path, "a", text);
				remember(list);
				return true;
			} catch (error) {
				log?.("memory: a decision could not be written down", {
					code: code(error),
				});
				state = "damaged";
				// so that a restart knows a decision is missing
				try {
					writeFileSync(unwritten, "", { mode: 0o600 });
				} catch {
					// nothing at all can be written; the database then takes no change either
				}
				return false;
			}
		},
		begin(at) {
			const found = read();
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const kept = found.decisions.filter((d) => d.kind !== "start");
			const next = `${path}.next`;
			write(
				next,
				"w",
				[...kept, { kind: "start" as const, at }].map(line).join(""),
			);
			if (found.damaged)
				try {
					renameSync(path, `${path}.damaged`);
				} catch (error) {
					if (code(error) !== "ENOENT") throw error;
				}
			renameSync(next, path);
			rmSync(unwritten, { force: true });
			state = "ok";
		},
	};
}

/**
 * Makes the list hold again. Everything in the database is done before this returns its promise, so no request sees what
 * the list forbids; then the files and keys of what was deleted go. A share that is away keeps its files until later: the
 * promise is then false.
 */
export function applyDecisions(deps: {
	db: Db;
	raw: Pick<RawStore, "purge">;
	decisions: Decision[];
	projects: Pick<Projects, "enforce">;
	devices: Pick<Devices, "enforce">;
	activity?: Pick<Activity, "remove" | "removeCounts">;
	noteStatus?: Pick<NoteStatus, "forget">;
	/** Takes from the facts that stay what points into these sessions. */
	unlink?: (sessions: string[]) => void;
	/** Takes the quoted words from what was drawn from sessions the keep time took. */
	unquote?: (sessions: string[]) => void;
	/** Takes the running notes and summaries the owner had deleted. */
	dropNotes?: (ids: string[]) => void;
}): Promise<boolean> {
	const projects: string[] = [];
	const sessions: { id: string; projectId: string }[] = [];
	deps.db.transaction(() => {
		const facts: string[] = [];
		for (const decision of deps.decisions)
			if (decision.kind === "fact") facts.push(decision.id);
			else if (decision.kind === "session" && decision.facts === "kept")
				deps.unquote?.([decision.id]);
			// also what was drawn from a deleted session while its deletion ran
			else if (decision.kind === "session" && decision.facts !== "kept") {
				deps.unlink?.([decision.id]);
				facts.push(
					...deps.db
						.select({ id: memoryFact.id })
						.from(memoryFact)
						.where(
							and(eq(memoryFact.sessionId, decision.id), not(factAskedFor())),
						)
						.all()
						.map((fact) => fact.id),
				);
			}
		const dropNote = (noteId: string) =>
			void deps.db
				.delete(assistantMemory)
				.where(eq(assistantMemory.id, noteId))
				.run();
		deps.dropNotes?.(
			deps.decisions.flatMap((d) => (d.kind === "note" ? [d.id] : [])),
		);
		// before the projects: a note goes with its fact
		dropFactRows(deps.db, facts, dropNote);
		// wrong, ended or current again: an older database does not know, and the last word holds
		const states = new Map<
			string,
			{ state: string; at: number; seen: boolean }
		>();
		for (const d of deps.decisions)
			if (d.kind === "wrong" || d.kind === "ended" || d.kind === "current")
				states.set(d.id, {
					state: d.kind,
					at: d.at,
					seen: d.kind === "current" && d.seen === true,
				});
		for (const [id, { state, at, seen }] of states) {
			const row = deps.db
				.select({
					state: memoryFact.state,
					level: memoryFact.level,
					noteId: memoryFact.noteId,
					updatedAt: memoryFact.updatedAt,
				})
				.from(memoryFact)
				.where(eq(memoryFact.id, id))
				.get();
			const wanted =
				state === "ended"
					? "replaced"
					: state === "wrong"
						? "wrong"
						: "current";
			// a row changed since the decision is the newer word
			if (!row || row.updatedAt > at) continue;
			const lower = seen && row.level !== "seen" && row.level !== "guess";
			if (row.state === wanted && !lower) continue;
			if (wanted !== "current" && row.noteId) dropNote(row.noteId);
			deps.db
				.update(memoryFact)
				.set({
					state: wanted,
					updatedAt: at,
					...(lower ? { level: "seen" as const } : {}),
					...(wanted === "current"
						? { endedAt: null, replacedBy: null }
						: { endedAt: at, noteId: null }),
				})
				.where(eq(memoryFact.id, id))
				.run();
		}
		// deletions first: an answer taken back asks "keep or delete?" only for what is still there
		for (const decision of deps.decisions) {
			if (decision.kind === "project") {
				projects.push(decision.id);
				deps.db
					.delete(memoryProject)
					.where(eq(memoryProject.id, decision.id))
					.run();
			} else if (decision.kind === "session") {
				sessions.push({ id: decision.id, projectId: decision.project });
				deps.db
					.delete(memorySession)
					.where(eq(memorySession.id, decision.id))
					.run();
			}
		}
		for (const decision of deps.decisions)
			if (decision.kind === "activity") {
				deps.activity?.remove(decision.what, decision.at);
				deps.noteStatus?.forget(decision.what, decision.at);
			} else if (decision.kind === "counts")
				deps.activity?.removeCounts(decision.at);
		deps.devices.enforce(deps.decisions);
		deps.projects.enforce(deps.decisions);
	});
	if (projects.length === 0 && sessions.length === 0)
		return Promise.resolve(true);
	return deps.raw.purge(projects, sessions).then(
		() => true,
		(error) => {
			// the records stay, so the files are tried again (the next round, the next start)
			if (!(error instanceof MemoryLater)) throw error;
			return false;
		},
	);
}
