import { rmSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { hostname as osHostname } from "node:os";
import {
	type AttentionItem,
	type MemoryInvite,
	type MemoryLocation,
	type MemoryReceiving,
	NeoError,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { TokenService } from "../api-tokens/service.js";
import { scrubFacts, scrubMemory } from "../assistant/scrub-memory.js";
import type { Usage } from "../assistant/usage.js";
import type { Db } from "../db/open.js";
import { assistantChat, memoryProject } from "../db/schema.js";
import type { FilesService } from "../files/service.js";
import type { JobService } from "../jobs/service.js";
import type { SecretStore } from "../secrets/store.js";
import type { StorageService } from "../storage/service.js";
import { createWeekAnswer, type WeekAnswer } from "./activity/answer.js";
import { limitAttention } from "./activity/attention.js";
import { type Counts, createCounts } from "./activity/counts.js";
import { createSendable, isBlocked } from "./activity/sendable.js";
import { type Activity, createActivity } from "./activity/store.js";
import { type ActivityViews, createActivityViews } from "./activity/views.js";
import {
	type AfterRestore,
	createAfterRestore,
	createKeptRecord,
	withAnswersLine,
} from "./after-restore.js";
import { type AgentRights, createAgentRights } from "./agent-files/rights.js";
import { type AgentFiles, createAgentFiles } from "./agent-files/store.js";
import { createApartList, noteApartUnknown } from "./apart-list.js";
import { createMemoryChanges, type MemoryChanges } from "./changes.js";
import { type CliFiles, readCli } from "./cli.js";
import { type ComputerLinks, createComputerLinks } from "./computer-links.js";
import {
	applyDecisions,
	createDecisionLog,
	type DecisionLog,
} from "./decisions.js";
import { createDevices, type Devices } from "./devices.js";
import { createIndexDocs, docId, FACT_DOCS } from "./docs.js";
import { createDrawModel, type DrawModel } from "./draw/model.js";
import { createPending, type Pending } from "./draw/pending.js";
import { createDrawQueue, type DrawQueue } from "./draw/queue.js";
import { readDrawSettings } from "./draw/settings.js";
import { MemoryLater } from "./errors.js";
import { createExport, type MemoryExport } from "./export.js";
import { createFactsApp, type FactsApp } from "./facts/app.js";
import { createLinksView, type LinksView } from "./facts/links-view.js";
import {
	createNoteMirror,
	createNotes,
	type FactNotes,
} from "./facts/notes.js";
import { createFacts, type Facts, factDevice } from "./facts/store.js";
import { createTopics, type Topics } from "./facts/topics.js";
import { createGithub, type Github } from "./github/sync.js";
import {
	type ClaudeMemImport,
	createClaudeMemImport,
} from "./import/claude-mem.js";
import { createImportedDraw } from "./import/drawn.js";
import { defaultReader, type ExportReader } from "./import/reader.js";
import { type ChatReminder, createChatReminder } from "./import/reminder.js";
import { type ChatImports, createChatImports } from "./import/service.js";
import { createIndexClient } from "./index/client.js";
import { createIndexer, type Indexer } from "./index/indexer.js";
import { createModel, type ModelState } from "./index/model.js";
import type { Transport } from "./index/transport.js";
import {
	heldAttention,
	namedTogether,
	startAnewAfterRestore,
} from "./installation.js";
import { createKeep, type Keep } from "./keep.js";
import {
	createActivityKeys,
	createFactKeys,
	createNoteKeys,
	createProjectKeys,
	createTopicKey,
} from "./keys.js";
import { createLists, type Lists } from "./lists.js";
import {
	createLocations,
	type LocationDeps,
	type MemoryLocations,
	type MemoryNas,
	memoryDirs,
} from "./location.js";
import { createMemoryMachines, type MemoryMachines } from "./machines.js";
import { createMemoryMcp } from "./mcp.js";
import { createMoveJob } from "./move-job.js";
import type { MemoryNasBind } from "./nas-bind.js";
import { createBatches } from "./pages/batches.js";
import { mayWrite, mayWriteFrom } from "./pages/input.js";
import { createMemoryMap } from "./pages/map.js";
import { pageRecords } from "./pages/remove.js";
import {
	createMemoryPages,
	type MemoryPages,
	type PageNotes,
} from "./pages/wiring.js";
import {
	type MemoryPluginDeps,
	registerMemoryPluginRoute,
} from "./plugin-route.js";
import { createProjects, type Projects } from "./projects.js";
import {
	createRawStore,
	type RawSession,
	type RawStore,
	type RawStoreDeps,
} from "./raw-store.js";
import { createRemoval, type Drawn, type Removal } from "./remove.js";
import {
	type MemoryLimits,
	type MemoryRouteDeps,
	registerMemoryRoute,
	startListNotes,
} from "./route.js";
import { createRunningApp, type RunningApp } from "./running/app.js";
import { notesBy, notesSince, readNotesSettings } from "./running/settings.js";
import { createNoteStatus } from "./running/status.js";
import {
	createRunningNotes,
	type RunningNotes,
	skipNoteNumbers,
} from "./running/store.js";
import {
	createSearch,
	deviceScope,
	type Search,
	topicSight,
} from "./search.js";
import { createSortRecord } from "./sort/record.js";
import { createSorting, holdSorting, type Sorting } from "./sort/run.js";
import { createMemoryTools, type MemoryTools } from "./tools.js";
import { createViews, type MemoryViews } from "./views.js";

// Memory's parts, put together in one place. Nothing here runs while the feature `memory` is off: no folder, no key, no
// route and no timer.

/** How often neod looks whether a repository is due to be asked about. */
const GITHUB_MS = 5 * 60_000;
/** How often a restore that could not be finished is tried again. */
const RETRY_MS = 60_000;

/** What the list of decisions says was deleted for good. */
function deletedOf(decisions: Pick<DecisionLog, "read">) {
	const gone = { projects: new Set<string>(), sessions: new Set<string>() };
	for (const decision of decisions.read().decisions)
		if (decision.kind === "project") gone.projects.add(decision.id);
		else if (decision.kind === "session") gone.sessions.add(decision.id);
	return gone;
}

export interface MemoryDeps {
	db: Db;
	secrets: Pick<
		SecretStore,
		"get" | "put" | "delete" | "list" | "mac" | "updatedAt"
	>;
	tokens: TokenService;
	clock: () => number;
	/** `NEO_MEMORY_DIR` (`/var/lib/neo/memory`); the other folders of Memory are beside it. */
	dir: string;
	/** The NAS shares; absent when this server has none. */
	nas?: MemoryNas & Partial<Pick<StorageService, "registerUser">>;
	/** The job system, for the move. */
	jobs?: Pick<JobService, "register" | "start" | "list" | "cancel">;
	/** The root helper's bind of the NAS folder (the real host). */
	nasBind?: MemoryNasBind;
	hostname?: () => string;
	log?: (message: string, detail?: Record<string, unknown>) => void;
	limits?: Partial<MemoryLimits>;
	/** For tests: see `RawStoreDeps.write`. */
	write?: RawStoreDeps["write"];
	/** For tests: see `LocationDeps`. */
	nasLimitMs?: number;
	statfs?: LocationDeps["statfs"];
	/** How often a restore that could not be finished is tried again (a minute; tests shorten it). */
	restoreRetryMs?: number;
	/** How an export of web chats is read; tests replace the thread. */
	importReader?: ExportReader;
	/** How the search index is reached; absent: this server has none, and nothing is searched. */
	index?: { transport: Transport };
	/** A hardware check runs: the index takes nothing in meanwhile. */
	holds?: () => boolean;
	/**
	 * Fetches the search model. Absent: nothing is downloaded, and the index has what it needs (the mock host's stand-in).
	 */
	fetch?: typeof fetch;
	/** The login user's files: the shared folder "Agent files" is one of them. */
	files?: FilesService;
	/** Asks GitHub about pull requests while the owner has it on. Absent: nothing is asked (the mock host). */
	githubFetch?: typeof fetch;
	/**
	 * What drawing facts needs: the Assistant's key and cost meter. Absent: nothing is ever drawn. `model` stands in for the
	 * API (the mock host, tests).
	 */
	draw?: {
		apiKey(): string | undefined;
		usage: Pick<Usage, "reserveMemory" | "sourceMonthMicros"> &
			/** Without it no page is written: nothing is sent that cannot be counted. */
			Partial<Pick<Usage, "recordPages" | "recordSort">>;
		baseURL?: string;
		fetch?: typeof fetch;
		model?: DrawModel;
	};
	/** Where Memory writes its pages. Absent while Notes is off: then there are none. */
	pageNotes?: PageNotes;
}

/** What pages are sent with; nothing where the model is a stand-in or their cost cannot be counted. */
function pageSender(drawing: MemoryDeps["draw"]) {
	const recordPages = drawing?.usage.recordPages;
	if (!drawing || drawing.model || !recordPages) return undefined;
	const { apiKey, usage, baseURL, fetch } = drawing;
	return {
		apiKey,
		baseURL,
		fetch,
		usage: { recordPages, sourceMonthMicros: usage.sourceMonthMicros },
	};
}

/** What sorting in is sent with; nothing where the model is a stand-in or its cost cannot be counted. */
function sortSender(drawing: MemoryDeps["draw"]) {
	const recordSort = drawing?.usage.recordSort;
	if (!drawing || drawing.model || !recordSort) return undefined;
	const { apiKey, baseURL, fetch } = drawing;
	return {
		keyed: () => apiKey() !== undefined,
		batches: createBatches({ apiKey, baseURL, fetch }),
		usage: { recordSort },
	};
}

/** Without the parts to draw with. */
const NO_DRAWING: DrawModel = {
	ready: () => "off",
	keyed: () => false,
	affords: () => false,
	draw: async () => ({ ok: false, code: "off" }),
};

/** The free bytes of the disk `path` is on. */
const freeOn = async (path: string) => {
	const found = await statfs(path);
	return found.bavail * found.bsize;
};

/** What stands in for the model where none is downloaded. */
const NO_DOWNLOAD = {
	state: (): ModelState => ({ state: "ready", doneBytes: 0, totalBytes: 0 }),
	ensure: async () => {},
	stop() {},
};

export interface Memory {
	devices: Devices;
	/** The machines neod manages, which get their access with the plugin. */
	machines: MemoryMachines;
	projects: Projects;
	raw: RawStore;
	/** The short facts neod keeps, with their history. */
	facts: Facts;
	/** The subjects facts are about, across projects. */
	topics: Topics;
	/** After a step of the Assistant was stored: what was deleted while it was made goes from it too. */
	scrubAgain(): void;
	activity: Activity;
	activityViews: ActivityViews;
	/** "What did I do last week?". */
	weekAnswer: WeekAnswer;
	/** The token sums of folders answered No. */
	counts: Counts;
	/** Pull requests asked from GitHub. */
	github: Github;
	/** The line about a Claude limit, as the settings ask for it. */
	/** What the screens about topics ask. */
	links: LinksView;
	/** "Sort in what is there". Absent: this server cannot send to Claude. */
	sorting?: Sorting;
	attention: () => AttentionItem[];
	agentFiles?: AgentFiles;
	agentRights: AgentRights;
	/** Running notes of sessions and their summaries. */
	running: RunningNotes;
	/** The owner deletes notes or summaries: also out of the search index and the Assistant's chats. */
	deleteNotes(ids: string[]): void;
	/** What the screens ask about running notes. */
	runningApp: RunningApp;
	/** The import of web chats. */
	imports: ChatImports;
	/** The monthly reminder to import web chats again. */
	chatReminder: ChatReminder;
	/** The import of what claude-mem collected on the computers. */
	claudeMem: ClaudeMemImport;
	/** The computers the owner named the same, and what a change would do. */
	computerLinks: ComputerLinks;
	/** The lists ticked with the `neod` command that wait for the owner. */
	lists: Lists;
	/** Starts the import of the notes a confirmed list asked for, where the computer can. */
	startListNotes(device: string): void;
	/** The Assistant's notes, kept as facts of no project. */
	notes: FactNotes;
	/** What the memory tools answer. */
	tools: MemoryTools;
	/** Drawing facts from sessions: the model and what waits for it. */
	draw: { model: DrawModel; queue: DrawQueue };
	/** Memory's pages in Notes; absent while Notes is off. */
	pages?: MemoryPages;
	map: ReturnType<typeof createMemoryMap>;
	/** The Assistant's corrections and deletions, each after a click. */
	changes: MemoryChanges;
	/** What the screens ask about facts and drawing. */
	factsApp: FactsApp;
	/** The rows of "Only facts" sessions that wait for their facts. */
	pending: Pending;
	places: MemoryLocations;
	/** The raw folder on neod's disk and the ones beside it (deletions, index, model). */
	dirs: ReturnType<typeof memoryDirs>;
	/** Deleting writes its records here first (`decisions.record`). */
	decisions: DecisionLog;
	/** Deleting for good: by project, computer, age, everything, or a whole project. */
	removal: Removal;
	/** The keep time and its daily round. */
	keep: Keep;
	/** What the app reads. */
	views: MemoryViews;
	/** Builds the search index anew beside the one in use; absent where this server has none. Throws `NeoError`. */
	rebuild?: () => Promise<void>;
	/** Absent where this server has no search index. */
	search?: Search;
	export: MemoryExport;
	/** What a restore of neod left to do; `start` goes on with it by itself. */
	restore: AfterRestore;
	/** The folder a backup of neod reads the conversations from. Throws `MemoryLater` when it cannot be read now. */
	backupSource(): Promise<string>;
	/** Starts the move as a job; returns its id. Throws `NeoError` (no NAS set up, already there, a move runs). */
	startMove(to: MemoryLocation): Promise<string>;
	/** Ends a move: everything stays where it was. */
	stopMove(): Promise<void>;
	/** The neod command as neod hands it out, looked at when neod started. */
	cli: CliFiles | undefined;
	receiving: {
		/** Whether the device routes take anything at all: false while the list of decisions is not to be trusted. */
		open(): boolean;
		/** For the overview, with the reasons that end by themselves (disk, NAS). */
		state(): Promise<MemoryReceiving>;
		/** The owner saw the answers after a list was lost or damaged: the list starts anew. */
		confirm(): void;
		/** The owner's answer to the question after a restore without the list. Throws `NeoError` when none is open. */
		putBack(yes: boolean): void;
		/** The owner saw the keep time a restore brought back; what is older than it goes now. Throws `NeoError`. */
		confirmKeep(): void;
	};
	/** A one-time code for "Add a computer", as the command to run there. */
	invite(origin: string): MemoryInvite;
	/** Called after rows of a session were stored; returns the way to stop. */
	onStored(listener: (session: RawSession) => void): () => void;
	/** Goes on with a move that was cut off and starts the keep rounds. Call once the server runs. */
	start(): void;
	stop(): void;
	route: Omit<MemoryRouteDeps, "originAllowed" | "peerAddress" | "clientIp">;
}

export function createMemory(deps: MemoryDeps): Memory {
	const { db, tokens, clock, log } = deps;
	const dirs = memoryDirs(deps.dir);
	const decisions = createDecisionLog(dirs.deletions, log);
	/** The switches "Keep to itself". Where they cannot be read, nothing is shared until the owner saw it. */
	const apartList = createApartList(dirs.deletions, log);
	noteApartUnknown(db, apartList.damaged(), clock());
	const apartAttention = (): AttentionItem[] =>
		apartList.damaged()
			? [
					{
						id: "memory-apart-unknown",
						level: "warn",
						title: "Memory keeps every project to itself",
						detail:
							"The list of what you kept to itself cannot be read, so no project shares anything with another. Open Memory to start the list anew, then check the switch on your projects.",
						href: "/memory",
					},
				]
			: [];
	const note = (decision: Parameters<DecisionLog["record"]>[0]) =>
		void decisions.record(decision);
	const record = createKeptRecord({
		db,
		dir: dirs.deletions,
		clock,
		log,
	});
	const places = createLocations({
		db,
		clock,
		dir: deps.dir,
		nas: deps.nas,
		bind: deps.nasBind,
		hostname: deps.hostname ?? osHostname,
		nasLimitMs: deps.nasLimitMs,
		statfs: deps.statfs,
		saving: record.placeSaved,
		log,
	});
	// Before anything looks at a place: after a restore the database names the places of the backup's time.
	const restore = createAfterRestore({
		db,
		record,
		places,
		raw: () => raw,
		restoredDir: dirs.restored,
		listed: decisions.state() === "ok",
		deleted: () => deletedOf(decisions),
		clock,
		log,
	});
	const written = record.written(() => places.state());
	const raw = createRawStore({
		db,
		keys: createProjectKeys(deps.secrets),
		places,
		write: deps.write,
		written,
		holdMoves: () => restore.pending(),
		deleted: () => deletedOf(decisions),
		log,
	});
	const devices = createDevices({
		db,
		tokens,
		clock,
		record: note,
		first() {
			try {
				decisions.begin(clock());
			} catch (error) {
				// without a list the next look finds receiving closed
				log?.("memory: the list of decisions could not be started", {
					code: (error as NodeJS.ErrnoException).code ?? "unknown",
				});
			}
		},
	});
	const lists = createLists({ db, clock });
	// the neod command is looked at once: what is offered and what is handed out are the same
	const cli = readCli();
	/** Whether rows of "Only facts" folders are taken: decided once the drawing below is put together. */
	let takesFacts = () => false;
	/** And the topics and pages of a project that was kept to itself; set once there are any. */
	let apartChanged = (_project: string, _apart: boolean) => {};
	const projects = createProjects({
		db,
		clock,
		record: note,
		takesFacts: () => takesFacts(),
		// the store is made below; a join only happens once all of this stands
		moveActivity: (from, into) => activity.move(from, into),
		apart: apartList,
		apartChanged: (project, apart) => apartChanged(project, apart),
	});
	const topics = createTopics({
		db,
		key: createTopicKey(deps.secrets),
		clock,
	});
	const factKeys = createFactKeys(deps.secrets);
	/** A deleted fact leaves the search index at once; set once there is one. */
	let leaveIndex = () => {};
	/** And the pages; set once there are any. */
	let factsGone = (_ids: string[]) => {};
	/** Deleted since the Assistant last stored a step: that step may have been made before the deletion. */
	const lately: { id: string; noteId: string | null }[] = [];
	const facts = createFacts({
		db,
		keys: factKeys,
		clock,
		record: (decision) => decisions.record(decision),
		marks: {
			of: (value) => deps.secrets.mac("memory/forgotten", value),
			gone: decisions.goneFact,
		},
		mirror: createNoteMirror(db),
		forgotten(gone) {
			lately.push(...gone);
			scrubFacts(db, gone);
			leaveIndex();
			factsGone(gone.map((fact) => fact.id));
		},
		log,
	});
	const agentFiles =
		deps.files && createAgentFiles({ db, files: deps.files, clock });
	// what has lain in the trash of the shared folder long enough goes, once a day
	let sweeping: ReturnType<typeof setInterval> | undefined;
	const activity = createActivity({
		db,
		keys: createActivityKeys(deps.secrets),
		clock,
	});
	const activityViews = createActivityViews({ db, activity, facts, clock });
	const noteStatus = createNoteStatus({ db, clock });
	const github = createGithub({
		db,
		secrets: deps.secrets,
		activity,
		fetch: deps.githubFetch,
		collected: () => activityViews.settings().collect.prs,
		clock,
		log,
	});
	let asking: ReturnType<typeof setInterval> | undefined;
	const counts = createCounts({
		db,
		collect: () => activityViews.settings().collect,
		clock,
	});
	const projectExists = (id: string) =>
		db
			.select({ id: memoryProject.id })
			.from(memoryProject)
			.where(eq(memoryProject.id, id))
			.get() !== undefined;
	/** The Assistant's notes, with their facts behind them. */
	const notes = createNotes({
		db,
		facts,
		clock,
		log,
		// without the secret store no fact can be sealed: the notes then work as before
		ready() {
			try {
				factKeys.ensure(null);
				return true;
			} catch {
				return false;
			}
		},
	});
	const running = createRunningNotes({
		db,
		keys: createNoteKeys(deps.secrets),
		clock,
		record: (...list) => decisions.record(...list),
		deleted: decisions,
		log,
	});
	// facts drawn from notes imported from claude-mem: which were read, and that each goes with its note
	const importedDraw = createImportedDraw({
		db,
		clock,
		notes: running.imported,
		facts,
		scrub: (ids) =>
			void scrubFacts(
				db,
				ids.map((id) => ({ id, noteId: null })),
			),
		gone: (ids) => offPages(ids),
		log,
	});
	const listeners = new Set<(session: RawSession) => void>();
	const failed = (what: string) => (error: unknown) =>
		log?.(what, { code: (error as Error).name });
	let applied = true;
	const apply = () => {
		const done = applyDecisions({
			db,
			raw,
			decisions: decisions.read().decisions,
			projects,
			devices,
			activity,
			noteStatus,
			unlink: facts.unlinkSessions,
			unquote: facts.unquote,
			dropNotes: (ids) => running.drop(ids),
		});
		// all in the database is done by now: the names of what went go too
		topics.sweep();
		return done;
	};
	const pending = createPending({
		db,
		keys: createFactKeys(deps.secrets),
		dir: dirs.pending,
		clock,
		log,
	});
	// Pages in Notes, written at night. A stand-in model (the mock host) sends nothing.
	const pages =
		deps.pageNotes &&
		createMemoryPages({
			db,
			clock,
			secrets: deps.secrets,
			facts,
			notes: deps.pageNotes,
			send: pageSender(deps.draw),
			ready: () => listed() && !restore.pending(),
			deleted: (project) => deletedOf(decisions).projects.has(project),
			decisions,
			zone: activityViews.zone,
			log,
		});
	/** A fact that went takes its paragraphs' text along at once. */
	const offPages = (ids?: string[]) => pages?.removal.reconcile(ids);
	factsGone = offPages;
	apartChanged = (project, apart) => {
		topics.setApart(project);
		if (apart) pages?.keptApart(project);
	};
	// a database a restore brought back keeps to itself what was, before anything is asked of it
	projects.enforceApart();
	/** What a deletion takes besides the conversations. */
	const drawn: Drawn = {
		matching: facts.matching,
		async remove(what, noted, { whole, touched }) {
			const of = facts.projectsOf(noted);
			facts.drop(noted);
			// now, while the conversations are still there to say what points into them
			facts.unlink(what);
			const waiting = pending.removeFor(what);
			scrubMemory(db, [...new Set([...whole, ...touched, ...of])]);
			await waiting;
			// what was drawn while the waiting text went
			facts.removeFor(what);
			facts.dropKeys(whole);
			offPages();
		},
		aged: facts.unquote,
		async finish({ facts: noted, projects, sessions, aged, touched }) {
			facts.drop(noted);
			facts.unlinkSessions(sessions);
			facts.unquote(aged);
			const waiting = projects.map((id) => pending.removeFor({ forget: id }));
			// an older database has the copies in chats again that the deletion took
			scrubMemory(db, [...new Set([...projects, ...touched])]);
			await Promise.all(waiting);
			facts.dropKeys(projects);
			offPages();
		},
	};
	const removal = createRemoval({
		db,
		raw,
		decisions,
		clock,
		activity,
		noteStatus,
		drawn,
		agentFiles,
		topics,
		imported: {
			going: running.imported.going,
			marks: running.imported.marks,
			drop(ids) {
				scrubMemory(db, running.drop(ids));
				importedDraw.sweep();
				leaveIndex();
			},
		},
		// what was chosen for the pages is noted with Notes off too, to hold once it is on again
		pages: pages?.removal ?? {
			records: (projects, choice) => pageRecords(db, projects, choice, clock()),
		},
	});
	restore.follow(removal);
	// before the search index listens: the notes of what goes are out of the database when it looks
	removal.onRemove(running.remove);
	// after it: a fact of an imported note that went goes too
	removal.onRemove(importedDraw.sweep);
	// the pages of a project whose data goes as a whole
	if (pages) removal.onRemove(({ projects }) => pages.removal.remove(projects));
	// a forgotten project's activity key goes with it
	removal.onRemove(({ projects }) => {
		for (const id of projects) if (!projectExists(id)) activity.forget(id);
	});
	const model = deps.fetch
		? createModel({
				dir: dirs.model,
				fetch: deps.fetch,
				clock,
				free: freeOn,
				log,
			})
		: NO_DOWNLOAD;
	const client =
		deps.index &&
		createIndexClient({
			transport: deps.index.transport,
			dir: dirs.index,
			clock,
			log,
		});
	// made here, before any route answers: it notes how far every session is now
	const indexer: Indexer | undefined =
		client &&
		createIndexer({
			db,
			raw,
			client,
			places,
			dirs,
			model,
			docs: createIndexDocs({ db, facts, running, pages: pages?.pages }),
			holds: deps.holds,
			restoring: () => restore.pending(),
			// the model is fetched only for a process that runs: a server without the unit downloads nothing
			answered: () => void model.ensure(),
			free: freeOn,
			clock,
			log,
		});
	// what is deleted leaves the index before its files and rows go
	if (indexer) removal.onRemove(indexer.remove);
	// a corrected or deleted fact leaves the index at once
	if (indexer) facts.onChange(() => indexer.changed());
	// and a topic that is left with no fact goes with its name
	facts.onChange(() => topics.sweep());
	if (indexer) running.onChange(() => indexer.changed());
	// and a paragraph written anew is indexed anew
	if (indexer) pages?.pages.onChange(() => indexer.changed());
	if (indexer)
		leaveIndex = () =>
			void indexer
				.forget()
				.catch(failed("memory: a fact stays in the index for now"));
	const keep = createKeep({
		db,
		clock,
		removal,
		log,
		changed() {
			written.count();
			written.note();
		},
		held: () => restore.keepHeld(),
	});
	const exporter = createExport({
		db,
		raw,
		places,
		clock,
		keepMonths: keep.months,
		activity,
		facts,
		running,
		pages: pages && {
			rows: pages.pages.rows,
			read: pages.section.read,
			off: pages.pages.offPage,
		},
	});
	// an upload of a run before this one: nothing waits for it
	rmSync(dirs.import, { recursive: true, force: true });
	const imports = createChatImports({
		db,
		raw,
		dir: dirs.import,
		reader: deps.importReader ?? defaultReader(),
		decisions,
		devices,
		keepMonths: keep.months,
		// asked at the call: what receiving says is put together below
		open: () => open(),
		clock,
		stored(session) {
			for (const listener of listeners) listener(session);
		},
		log,
	});
	removal.onDelete(imports.deleted);
	const claudeMem = createClaudeMemImport({
		db,
		clock,
		projects,
		running,
		keepMonths: keep.months,
		gone: decisions.gone,
		deleteNotes: (ids) => deleteNotes(ids),
		lists,
	});
	removal.onDelete(claudeMem.deleted);
	const views = createViews({
		db,
		raw,
		places,
		keep,
		exporter,
		dirs,
		tooLarge: projects.tooLarge,
		waits: projects.waits,
		index:
			indexer &&
			(() => ({
				index: indexer.status(),
				rebuildPercent: indexer.rebuildPercent(),
			})),
	});
	const { jobs } = deps;
	jobs?.register(createMoveJob(raw) as Parameters<JobService["register"]>[0]);
	const moves = () => jobs?.list({ active: true, kind: "memory.move" }) ?? [];
	const startMove: Memory["startMove"] = async (to) => {
		if (restore.pending())
			throw new NeoError(
				"CONFLICT",
				"The conversations are still being put back after a restore",
			);
		if (!jobs) throw new NeoError("UNAVAILABLE", "Moving is not available");
		// says at once that no NAS is set up
		places.target(to);
		if (moves().length > 0 || raw.moveProgress())
			throw new NeoError("CONFLICT", "The conversations are being moved");
		const { at, moving } = places.state();
		if (at.location === to && !moving)
			throw new NeoError("CONFLICT", "The conversations are there already");
		return (await jobs.start("memory.move", { to })).id;
	};
	const applyAll = () =>
		apply().then((gone) => {
			if (!gone) removal.filesLeft();
		});
	// What was decided holds before this line returns, so before any request is answered.
	let deleted: Promise<void> = Promise.resolve();
	try {
		deleted = applyAll().catch(
			failed("memory: not all files could be deleted"),
		);
		devices.sync();
		// after what was decided holds: what the notes table got while Memory was off
		notes.sync();
	} catch (error) {
		applied = false;
		failed("memory: the list of decisions could not be applied")(error);
	}
	// after a restore, and before any request is answered: a hold since the backup may have left no trace in the database
	restore.onRestore((at) => {
		const list = decisions.read().decisions;
		const named = decisions.state() === "ok" ? namedTogether(list) : null;
		db.transaction(() => {
			lists.clear();
			startAnewAfterRestore(db, at, named);
			skipNoteNumbers(db);
			// sorting in that was going waits for a click: nothing goes to Anthropic by itself
			holdSorting(db, at);
		});
	});
	removal.after(deleted);
	// receiving is closed until this is through
	void deleted.then(() => restore.run());
	deps.nas?.registerUser?.(async (share) => places.usersOf(share));
	const listed = () =>
		applied &&
		(!devices.known() || (decisions.state() === "ok" && !apartList.damaged()));
	const open = () => listed() && !restore.pending();
	const drawing = deps.draw;
	const drawModel: DrawModel = !drawing
		? NO_DRAWING
		: (drawing.model ??
			createDrawModel({
				apiKey: drawing.apiKey,
				settings: () => readDrawSettings(db),
				usage: drawing.usage,
				baseURL: drawing.baseURL,
				fetch: drawing.fetch,
				log,
			}));
	/** The facts the search index finds for some words, closest first. */
	const factHits = client
		? async (words: string) => {
				const found = await client.call({
					op: "search",
					q: words,
					filter: { projects: [FACT_DOCS] },
				});
				return [
					...new Set((found.hits ?? []).map((hit) => docId(hit.session))),
				];
			}
		: undefined;
	const queue = createDrawQueue({
		db,
		raw,
		facts,
		model: drawModel,
		clock,
		pending,
		running,
		imported: importedDraw,
		topics,
		// the projects the computer may see, and its own session's even where that is kept to itself
		sight: (device, project) =>
			topicSight(deviceScope(db, projects, device, project ?? undefined)) ?? [],
		sendable: () => {
			const gone = deletedOf(decisions).projects;
			return db
				.select({ id: memoryProject.id })
				.from(memoryProject)
				.all()
				.map((project) => project.id)
				.filter((id) => mayWrite(db, id) && !gone.has(id));
		},
		closest: factHits
			? async (project, words) => {
					const ids = await factHits(words);
					const own = new Set(
						facts
							.list({ projects: [project], everywhere: false, ids, limit: 200 })
							.facts.map((fact) => fact.id),
					);
					// closest first, as the index ranks them
					return ids.filter((id) => own.has(id));
				}
			: undefined,
		open,
		deleted: () => deletedOf(decisions),
		log,
	});
	takesFacts = () => drawModel.ready() === "ready" && !queue.failing();
	const sender = sortSender(drawing);
	const sorting =
		sender &&
		createSorting({
			db,
			facts,
			topics,
			clock,
			...sender,
			record: createSortRecord(dirs.deletions),
			open,
			deleted: (project) => deletedOf(decisions).projects.has(project),
			similar: factHits,
			log,
		});
	let retry: ReturnType<typeof setTimeout> | undefined;
	let stopped = false;
	let started = false;
	let gone = false;
	/** What waits for a restore to be done with: the keep rounds, and a move that was cut off. */
	const goOn = async (): Promise<void> => {
		clearTimeout(retry);
		if (!(await restore.run())) {
			// while the owner is asked, the answer goes on from here
			if (stopped || restore.asking()) return;
			clearTimeout(retry);
			retry = setTimeout(
				() => void goOn().catch(failed("memory: a move could not go on")),
				deps.restoreRetryMs ?? RETRY_MS,
			);
			retry.unref();
			return;
		}
		if (stopped || gone) return;
		gone = true;
		keep.start();
		const { moving } = places.state();
		// a move that was cut off goes on where it can be seen and stopped
		if (moving && jobs) await startMove(moving.location);
		else await raw.resume();
	};
	/** Whether the device routes take anything, and why not. */
	const taking = async (): Promise<MemoryReceiving> => {
		const asked = restore.asking() ? { askPutBack: true as const } : {};
		if (!listed())
			return {
				open: false,
				reason:
					decisions.state() === "missing" ? "list-missing" : "list-damaged",
				...asked,
			};
		if (restore.asking()) return { open: false, reason: "put-back", ...asked };
		const place = places.state().at;
		try {
			if (await places.low(place, await places.root(place)))
				return { open: false, reason: "disk-full" };
		} catch {
			return {
				open: false,
				reason: place.location === "nas" ? "nas-away" : "disk-full",
			};
		}
		if (restore.pending()) return { open: false, reason: "restoring" };
		return { open: true, reason: null };
	};
	const receiving: Memory["receiving"] = {
		open,
		async state() {
			const now = await taking();
			// asked beside whatever else holds, once the files are through
			return restore.keepHeld() && !restore.pending()
				? {
						...now,
						confirmKeep: {
							keepMonths: keep.months(),
							...(restore.lost() ? { lost: restore.lost() } : {}),
						},
					}
				: now;
		},
		confirm() {
			if (!applied) {
				void applyAll().catch(failed("memory: not all files could be deleted"));
				applied = true;
			}
			decisions.begin(clock());
			apartList.begin();
			noteApartUnknown(db, false, clock());
		},
		putBack(yes) {
			restore.answer(yes);
			if (started) void goOn().catch(failed("memory: a move could not go on"));
			else void restore.run();
		},
		confirmKeep() {
			restore.confirmKeep();
			void keep.run().catch(failed("memory: old conversations stayed"));
		},
	};
	const factsApp = createFactsApp({
		db,
		facts,
		queue,
		pending,
		model: drawModel,
		monthMicros: () => drawing?.usage.sourceMonthMicros("memory") ?? 0,
		clock,
		zone: activityViews.zone,
		notes: running,
	});
	const search =
		client && indexer
			? createSearch({
					db,
					client,
					going: indexer.going,
					rebuilding: () => indexer.rebuildPercent() !== null,
					ready: indexer.ready,
					docs: {
						fact(id) {
							const found = facts.get(id)?.fact;
							return found && factsApp.row(found);
						},
						chat(id) {
							const found = db
								.select({
									title: assistantChat.title,
									at: assistantChat.updatedAt,
								})
								.from(assistantChat)
								.where(eq(assistantChat.id, id))
								.get();
							return found;
						},
						note: running.get,
						summary: running.summary,
						page: pages?.views.found,
					},
				})
			: undefined;
	const tools = createMemoryTools({
		db,
		facts,
		views,
		search,
		similar: factHits
			? async (query, also) => {
					// the index is down: the newest facts are searched alone
					const found = await Promise.all(
						[query, also].map((words) =>
							words ? factHits(words).catch(() => []) : [],
						),
					);
					return found.flat();
				}
			: undefined,
		running,
		topics,
		timeline: activityViews.timeline,
		days: () => ({
			zone: activityViews.zone(),
			dayEnds: activityViews.settings().dayEnds,
		}),
		clock,
	});
	/** The owner deletes notes: out of the database, the search index and the Assistant's chats. */
	const deleteNotes = (ids: string[]) => {
		scrubMemory(db, running.delete(ids));
		importedDraw.sweep();
		leaveIndex();
	};
	const agentRights = createAgentRights(db, clock);
	const changes = createMemoryChanges({ db, facts });
	const weekAnswer = createWeekAnswer({
		views: activityViews,
		projectName: (id) =>
			db
				.select({ name: memoryProject.name })
				.from(memoryProject)
				.where(eq(memoryProject.id, id))
				.get()?.name ?? "a project",
		blocked: (project) => isBlocked(db, project),
		mayGo(id, project) {
			const fact = facts.get(id)?.fact;
			const device = fact && factDevice(fact);
			return device === undefined || mayWriteFrom(db, project, device);
		},
		sendable: createSendable(db),
		model: () => drawModel,
	});
	const limits = limitAttention(activityViews, clock);
	const chatReminder = createChatReminder({
		db,
		clock,
		lastImportAt: () => imports.status().report?.at,
	});
	return {
		devices,
		pages,
		// without Notes there are no pages, and the rest of the map stands
		map: createMemoryMap({
			db,
			facts,
			topics,
			pages: pages
				? { rows: pages.pages.rows, paragraphs: pages.section.shown }
				: { rows: () => [], paragraphs: () => [] },
			note: (noteId) => pages?.section.note(noteId) ?? null,
			clock,
		}),
		weekAnswer,
		machines: createMemoryMachines({
			db,
			clock,
			devices,
			hostname: deps.hostname ?? osHostname,
		}),
		projects,
		raw,
		facts,
		topics,
		links: createLinksView({ db, facts, topics, rows: factsApp }),
		sorting,
		scrubAgain: () => void scrubFacts(db, lately.splice(0)),
		activity,
		activityViews,
		counts,
		github,
		attention: withAnswersLine(
			() => [
				...limits(),
				...(pages?.attention() ?? []),
				...heldAttention(db),
				...apartAttention(),
				...chatReminder.attention(),
			],
			restore,
		),
		agentFiles,
		agentRights,
		running,
		deleteNotes,
		claudeMem,
		// what is only looked at writes nothing to the list of decisions: it would come back after a restore
		lists,
		startListNotes: (device) => startListNotes({ lists, claudeMem }, device),
		computerLinks: createComputerLinks({
			db,
			devices: createDevices({ db, tokens, clock }),
			projects: createProjects({
				db,
				clock,
				takesFacts: () => takesFacts(),
				moveActivity: (from, into) => activity.move(from, into),
			}),
		}),
		runningApp: createRunningApp({
			db,
			clock,
			draws: () => readDrawSettings(db).on && drawModel.keyed(),
			running,
			status: noteStatus,
			zone: () => activityViews.zone(),
			deleteNotes,
		}),
		imports,
		chatReminder,
		notes,
		draw: { model: drawModel, queue },
		changes,
		factsApp,
		pending,
		places,
		dirs,
		decisions,
		removal,
		keep,
		views,
		rebuild: indexer?.rebuild,
		search,
		tools,
		export: exporter,
		restore,
		async backupSource() {
			// a backup made now would hold the files without those still to be put back
			if (restore.pending()) throw new MemoryLater(60);
			return places.root(places.state().at);
		},
		startMove,
		async stopMove() {
			// it may have ended meanwhile
			for (const job of moves()) await jobs?.cancel(job.id).catch(() => {});
			await raw.stopMove();
		},
		receiving,
		cli,
		invite(origin) {
			const { code, expiresAt } = devices.invite();
			return {
				command: `curl -fsS ${origin}/memory/connect/${code} | sh`,
				expiresAt,
				...(cli
					? { cliCommand: `curl -fsS ${origin}/memory/connect/cli | sh` }
					: {}),
			};
		},
		onStored(listener) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
		start() {
			stopped = false;
			started = true;
			if (agentFiles) {
				const sweep = () =>
					void agentFiles.sweep().catch(failed("memory: the trash stayed"));
				clearInterval(sweeping);
				sweeping = setInterval(sweep, 86_400_000);
				sweeping.unref();
				sweep();
			}
			clearInterval(asking);
			// nothing is asked while a restore may still remove what was there
			asking = setInterval(() => {
				if (!restore.pending()) void github.tick();
			}, GITHUB_MS);
			asking.unref();
			if (indexer) {
				listeners.add(indexer.stored);
				indexer.start();
			}
			void deleted.then(goOn).catch(failed("memory: a move could not go on"));
			queue.start();
			pages?.start();
			sorting?.startTimer();
			// facts from before are marked whether they read like a permission, a few hundred at a time
			const mark = () => {
				if (!stopped && facts.backfill(500) === 500) setImmediate(mark);
			};
			setImmediate(mark);
		},
		stop() {
			stopped = true;
			clearInterval(sweeping);
			clearInterval(asking);
			clearTimeout(retry);
			queue.stop();
			pages?.stop();
			sorting?.stopTimer();
			keep.stop();
			void imports.stop();
			indexer?.stop();
			model.stop();
			client?.close();
		},
		route: {
			db,
			clock,
			tokens,
			devices,
			projects,
			lists,
			activity,
			counts,
			collect: () => activityViews.settings().collect,
			raw,
			facts,
			zone: activityViews.zone,
			pending,
			open,
			gone: decisions.gone,
			writesNotes: (device) => notesBy(db, "computer", device),
			notesSince: (device) => notesSince(db, device),
			notesOn: () => readNotesSettings(db).who !== "off",
			running,
			status: noteStatus,
			claudeMem,
			limits: deps.limits,
			log,
			delivered: queue.delivered,
			mcp: createMemoryMcp({
				db,
				tools,
				projects,
				agentFiles,
				rights: agentRights,
				log,
			}),
			stored(session) {
				for (const listener of listeners)
					try {
						listener(session);
					} catch (error) {
						failed("memory: a listener failed")(error);
					}
			},
		},
	};
}

/** The device routes and what a computer fetches, on the panel's app, and the start. */
export function registerMemory(
	app: FastifyInstance,
	memory: Memory,
	http: Pick<MemoryRouteDeps, "originAllowed" | "peerAddress" | "clientIp"> &
		/** The panel's private address; without one, computers are offered nothing to fetch. */
		Partial<Pick<MemoryPluginDeps, "origin">>,
): void {
	const { origin = () => undefined, ...device } = http;
	registerMemoryRoute(app, { ...memory.route, ...device });
	registerMemoryPluginRoute(app, {
		cli: memory.cli ?? null,
		devices: memory.devices,
		origin,
		originAllowed: http.originAllowed,
		peerAddress: http.peerAddress,
	});
	app.addHook("onReady", async () => memory.start());
	app.addHook("onClose", async () => {
		memory.stop();
		// an import that runs ends before the database closes
		await memory.imports.idle();
	});
}

/** `createMemory` when the feature is on and there is a folder for it; nothing otherwise. */
export function wireMemory(
	enabled: boolean,
	dir: string | undefined,
	deps: Omit<MemoryDeps, "dir">,
): Memory | undefined {
	if (enabled && dir) return createMemory({ ...deps, dir });
	// switched off, nothing would delete the text that waits for drawing after its day: it goes at once
	if (dir)
		for (const gone of [memoryDirs(dir).pending, memoryDirs(dir).import])
			rmSync(gone, { recursive: true, force: true });
	return undefined;
}
