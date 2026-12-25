import {
	type MemoryConversationNotes,
	type MemoryNotesStatus,
	type MemoryNotesWho,
	type MemoryNoteUsage,
	type MemoryNoteUsageRequest,
	NeoError,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { memoryDevice } from "../../db/schema.js";
import {
	readNotesSettings,
	writeNotesException,
	writeNotesWho,
} from "./settings.js";
import type { NoteStatus } from "./status.js";
import type { RunningNotes } from "./store.js";

// What the screens ask about running notes.

export interface RunningApp {
	/** What computers' calls took and when notes paused, between two days. */
	usage(request: MemoryNoteUsageRequest): MemoryNoteUsage;
	/** The notes and the summary of one conversation; nothing of one neod does not know. */
	conversation(session: string): MemoryConversationNotes;
	/** Deletes these notes or summaries for good. */
	delete(ids: string[]): void;
	/** Deletes every note and the summary of one conversation; returns their ids. */
	deleteAll(session: string): string[];
	status(): MemoryNotesStatus;
	set(who: MemoryNotesWho): MemoryNotesStatus;
	/** Throws `NeoError` NOT_FOUND for a computer neod never had. */
	except(device: string, excepted: boolean): MemoryNotesStatus;
}

export function createRunningApp(deps: {
	db: Db;
	clock: () => number;
	/** Whether neod draws facts now: notes "on neod" come with that call. */
	draws(): boolean;
	running: Pick<RunningNotes, "ofSession" | "imported">;
	status: Pick<NoteStatus, "paused" | "usage">;
	/** The time zone of the owner's page: the days of usage are its. */
	zone(): string | undefined;
	/** Deletes, also out of the search index and the Assistant's chats. */
	deleteNotes(ids: string[]): void;
}): RunningApp {
	const { db, clock, running } = deps;
	const status = (): MemoryNotesStatus => ({
		...readNotesSettings(db),
		draws: deps.draws(),
		paused: deps.status.paused(),
	});
	return {
		usage: (request) => deps.status.usage(request, deps.zone() ?? "UTC"),
		// the imported notes beside the running ones; where no summary was made here, the newest imported one
		conversation(session) {
			const { summary, notes } = running.ofSession(session);
			const imported = running.imported.ofSession(session);
			return {
				summary: summary ?? imported.summaries.at(-1) ?? null,
				notes: [...notes, ...imported.notes].sort((a, b) => a.at - b.at),
			};
		},
		delete: (ids) => deps.deleteNotes(ids),
		deleteAll(session) {
			const { summary, notes } = running.ofSession(session);
			const imported = running.imported.ofSession(session);
			const ids = [
				...notes,
				...(summary ? [summary] : []),
				...imported.notes,
				...imported.summaries,
			].map((note) => note.id);
			deps.deleteNotes(ids);
			return ids;
		},
		status,
		set(who) {
			writeNotesWho(db, who, clock());
			return status();
		},
		except(device, excepted) {
			const known = db
				.select({ id: memoryDevice.id })
				.from(memoryDevice)
				.where(eq(memoryDevice.id, device))
				.get();
			if (!known) throw new NeoError("NOT_FOUND", "No such computer");
			writeNotesException(db, device, excepted, clock());
			return status();
		},
	};
}
