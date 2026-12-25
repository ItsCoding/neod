import type { AttentionItem } from "@neo/shared";
import type { Usage } from "../../assistant/usage.js";
import type { Db } from "../../db/open.js";
import type { NotesEvents, NotesLive } from "../../notes/events.js";
import type { NotesStore } from "../../notes/store.js";
import type { SecretStore } from "../../secrets/store.js";
import type { Facts } from "../facts/store.js";
import { createPageKeys } from "../keys.js";
import { createBatches } from "./batches.js";
import { type Curator, createCurator } from "./curator.js";
import { mayWrite, mayWriteFrom } from "./input.js";
import { createSection, type Section } from "./section.js";
import { readPageSettings } from "./settings.js";
import { createPages, type Pages } from "./store.js";
import { createDocEditor } from "./sync.js";

// Memory's pages in Notes, put together: the paragraphs, the notes that show them and the run that writes them.

export interface PageNotes {
	store: NotesStore;
	events: NotesEvents;
	/** The editor of open notes; there once the sync socket is registered. */
	live(): NotesLive | undefined;
}

export interface MemoryPagesDeps {
	db: Db;
	clock: () => number;
	secrets: Pick<SecretStore, "get" | "put" | "delete">;
	facts: Pick<Facts, "get" | "changed">;
	notes: PageNotes;
	/** The Assistant's key and cost meter. Absent: nothing is ever sent. */
	send?: {
		apiKey(): string | undefined;
		usage: Pick<Usage, "recordPages" | "sourceMonthMicros">;
		baseURL?: string;
		fetch?: typeof fetch;
	};
	/** False while nothing may leave. */
	ready(): boolean;
	/** Whether a deletion of the project is noted. */
	deleted(project: string): boolean;
	/** The time zone the facts' days are named in, where the browser told one. */
	zone(): string | undefined;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

export interface MemoryPages {
	pages: Pages;
	section: Section;
	/** Absent where nothing can be sent. */
	curator?: Curator;
	attention(): AttentionItem[];
	/** Brings the notes in step and starts the minute's timer. */
	start(): void;
	stop(): void;
}

const EVERY_MS = 60_000;

export function createMemoryPages(deps: MemoryPagesDeps): MemoryPages {
	const { db, clock, facts, log, send } = deps;
	const pages = createPages({
		db,
		keys: createPageKeys(deps.secrets),
		facts,
		clock,
		log,
	});
	const section = createSection({ db, notes: deps.notes, pages });
	const curator =
		send &&
		createCurator({
			db,
			clock,
			batches: createBatches(send),
			keyed: () => Boolean(send.apiKey()),
			ready: deps.ready,
			settings: () => readPageSettings(db),
			usage: send.usage,
			section,
			pages,
			facts,
			store: deps.notes.store,
			editor: createDocEditor(deps.notes),
			allowed: (project) => mayWrite(db, project) && !deps.deleted(project),
			allowedFrom: (project, device) => mayWriteFrom(db, project, device),
			zone: deps.zone,
			log,
		});
	let timer: ReturnType<typeof setInterval> | undefined;
	return {
		pages,
		section,
		curator,
		attention: () => curator?.attention() ?? [],
		start() {
			curator?.sync();
			clearInterval(timer);
			if (!curator) return;
			timer = setInterval(() => void curator.tick(), EVERY_MS);
			timer.unref();
		},
		stop() {
			clearInterval(timer);
		},
	};
}
