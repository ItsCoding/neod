import type { AttentionItem } from "@neo/shared";
import { eq, inArray } from "drizzle-orm";
import type { Usage } from "../../assistant/usage.js";
import type { Db } from "../../db/open.js";
import { memoryFact, memoryProject } from "../../db/schema.js";
import type { NotesEvents, NotesLive } from "../../notes/events.js";
import type { NotesFilesService } from "../../notes/status.js";
import type { NotesStore } from "../../notes/store.js";
import type { SecretStore } from "../../secrets/store.js";
import type { DecisionLog } from "../decisions.js";
import type { Facts } from "../facts/store.js";
import { createPageKeys } from "../keys.js";
import { createPageAssist, type PageAssist } from "./assist.js";
import { createBatches } from "./batches.js";
import { createFlags, type Flags } from "./check-mine.js";
import { type Curator, createCurator } from "./curator.js";
import { mayWrite, mayWriteFrom } from "./input.js";
import { createPageRemoval, type PageRemoval } from "./remove.js";
import { createSection, type Section } from "./section.js";
import { readPageSettings } from "./settings.js";
import { createPages, type Pages } from "./store.js";
import { createDocEditor, ownerTook, syncPage } from "./sync.js";
import { createPageViews, type PageViews } from "./view.js";
import { createWeekly, type Weekly } from "./weekly.js";

// Memory's pages in Notes, put together: the paragraphs, the notes that show them and the run that writes them.

export interface PageNotes {
	store: NotesStore;
	events: NotesEvents;
	/** The editor of open notes; there once the sync socket is registered. */
	live(): NotesLive | undefined;
	/** The attachments, which go with a note deleted for good. */
	files?: NotesFilesService;
}

export interface MemoryPagesDeps {
	db: Db;
	clock: () => number;
	secrets: Pick<SecretStore, "get" | "put" | "delete">;
	facts: Pick<Facts, "get" | "changed" | "list">;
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
	/** The list of what the owner deleted. */
	decisions: Pick<DecisionLog, "read">;
	/** The time zone the facts' days are named in, where the browser told one. */
	zone(): string | undefined;
	log?: (message: string, detail?: Record<string, unknown>) => void;
}

export interface MemoryPages {
	pages: Pages;
	section: Section;
	/** What the owner's screens read. */
	views: PageViews;
	/** What the owner's Assistant may do with pages, on the owner's click. */
	assist: PageAssist;
	/** Absent where nothing can be sent. */
	curator?: Curator;
	/** The weekly check and its list. */
	weekly: Weekly;
	/** Where the owner's sentences and the facts disagree. */
	flags: Flags;
	/** What goes of the pages with what is deleted. */
	removal: PageRemoval;
	/** Brings the note of a page in step with its paragraphs. */
	sync(page: string): void;
	/** Notes what the owner did to neod's paragraphs on a page (`ownerTook`). */
	observe(page: string): void;
	/** Takes a project that is kept to itself from the pages it shares. */
	keptApart(project: string): void;
	/** Whether there is a key to send with. */
	keyed(): boolean;
	attention(): AttentionItem[];
	/** Carries out what was noted, brings the notes in step and starts the minute's timer. */
	start(): void;
	stop(): void;
}

const EVERY_MS = 60_000;

export function createMemoryPages(deps: MemoryPagesDeps): MemoryPages {
	const { db, clock, facts, log, send } = deps;
	const keys = createPageKeys(deps.secrets);
	const pages = createPages({ db, keys, facts, clock, log });
	const flags = createFlags({
		db,
		clock,
		facts,
		pages,
		store: deps.notes.store,
	});
	const section = createSection({
		db,
		notes: deps.notes,
		pages,
		flagged: flags.open,
	});
	const editor = createDocEditor(deps.notes);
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
			editor,
			allowed: (project) => mayWrite(db, project) && !deps.deleted(project),
			allowedFrom: (project, device) => mayWriteFrom(db, project, device),
			zone: deps.zone,
			log,
		});
	const weekly = createWeekly({
		db,
		facts,
		pages: { rows: pages.rows, paragraphs: section.shown },
		note: section.note,
		clock,
		enabled: () => readPageSettings(db).on,
		at: () => readPageSettings(db).at,
		flags,
	});
	const removal = createPageRemoval({
		db,
		pages,
		notes: deps.notes,
		editor,
		curator,
		keys,
		decisions: deps.decisions,
		clock,
		tidy: () => {
			weekly.prune();
			flags.tidy();
		},
		log,
	});
	let timer: ReturnType<typeof setInterval> | undefined;
	const failed = (error: unknown) =>
		log?.("memory: the pages could not be looked after", {
			code: (error as Error).name,
		});
	/** What was noted and not carried out goes first, then the week's check and the night's run. */
	const turn = async () => {
		await removal.replay();
		weekly.tick();
		await curator?.tick();
	};
	const sync = (page: string) =>
		syncPage({ pages, store: deps.notes.store, editor }, page);
	/**
	 * A project was kept to itself: what it wrote on pages that are not its own goes from them, and what others wrote on
	 * pages it made goes too. The facts behind it all count as changed, so that the next night writes them elsewhere.
	 */
	const keptApart = (project: string) => {
		const elsewhere = pages.paragraphs({}).filter((paragraph) => {
			const page = pages.page(paragraph.page);
			return (
				page?.kind === "topic" &&
				(page.madeBy === project) !== (paragraph.project === project)
			);
		});
		if (elsewhere.length === 0) return;
		const facts = elsewhere.flatMap((p) => pages.restsOn(p.id));
		const changed = pages.apply(
			elsewhere.map(
				(p) => ({ type: "drop", paragraph: p.id, version: p.version }) as const,
			),
			null,
		);
		if (facts.length > 0)
			db.update(memoryFact)
				.set({ updatedAt: clock() })
				.where(inArray(memoryFact.id, facts))
				.run();
		for (const page of changed)
			try {
				sync(page);
			} catch (error) {
				log?.("memory: a page could not be brought in step", {
					code: (error as Error).name,
				});
			}
	};
	return {
		keptApart,
		pages,
		section,
		assist: createPageAssist({
			db,
			pages,
			section,
			facts,
			notes: deps.notes,
			sync,
			allowed: (project) => mayWrite(db, project) && !deps.deleted(project),
			allowedFrom: (project, device) => mayWriteFrom(db, project, device),
		}),
		views: createPageViews({
			section,
			pages,
			facts,
			store: deps.notes.store,
		}),
		curator,
		weekly,
		flags,
		removal,
		sync,
		observe: (page) =>
			void ownerTook({ pages, store: deps.notes.store }, [page]),
		keyed: () => Boolean(send?.apiKey()),
		attention: () => curator?.attention() ?? [],
		start() {
			void removal
				.replay()
				.then(() => {
					removal.reconcile();
					// an older neod, run in between, does not know the switch and may have written onto shared pages
					for (const { id } of db
						.select({ id: memoryProject.id })
						.from(memoryProject)
						.where(eq(memoryProject.apart, true))
						.all())
						keptApart(id);
					curator?.sync();
				})
				.catch(failed);
			clearInterval(timer);
			timer = setInterval(() => void turn().catch(failed), EVERY_MS);
			timer.unref();
		},
		stop() {
			clearInterval(timer);
		},
	};
}
