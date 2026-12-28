import { randomUUID } from "node:crypto";
import {
	type AnswerReply,
	type AnswerRequest,
	type HelloRequest,
	MEMORY_FOLDERS_MAX,
	type MemoryAnswer,
	type MemoryHeldBack,
	NeoError,
	repositoryKey,
} from "@neo/shared";
import { and, asc, desc, eq, gt, inArray, lt, ne } from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	memoryAgentFile,
	memoryAgentVersion,
	memoryAnswer,
	memoryDevice,
	memoryFact,
	memoryGrant,
	memoryImported,
	memoryLift,
	memoryNoteCall,
	memoryNotePause,
	memoryPage,
	memoryParagraph,
	memoryParagraphOff,
	memoryParagraphOrigin,
	memoryPending,
	memoryProject,
	memorySession,
} from "../db/schema.js";
import type { ApartList } from "./apart-list.js";
import type { Decision } from "./decisions.js";
import {
	answerInForce,
	connectionsOf,
	heldBack,
	holdsBack,
	settleHold,
	settleHolds,
} from "./installation.js";

// Projects and the owner's answers. A folder of a computer (its random id) belongs to one project; the answer counts per
// computer and project. A project blocked in the app ("No on all computers") answers No to every computer, and so does every
// project of the same repository. All of it is synchronous: a question and the write that depends on it happen with nothing in
// between. What is taken back from a Yes goes to the list of decisions first (`decisions.ts`).

/** The most folders one computer can have here. */
export const MAX_FOLDERS = 1000;

/**
 * Every table that hangs on a project's row, and what happens to its rows of the project that is joined into another:
 * `moves` to that one; `apart`: a project with any of them is not joined; `goes` with the row. A test holds this against the
 * database, so that a new table fails until somebody has decided.
 */
export const ON_JOIN = {
	memory_agent_file: "moves",
	memory_agent_version: "moves",
	memory_answer: "moves",
	memory_commit: "moves",
	memory_github_repo: "moves",
	memory_note: "moves",
	memory_note_call: "moves",
	memory_note_pause: "moves",
	memory_paragraph_off: "moves",
	memory_paragraph_origin: "moves",
	memory_pr: "moves",
	memory_pr_seen: "moves",
	memory_usage: "moves",
	memory_fact: "apart",
	memory_imported: "apart",
	memory_page: "apart",
	memory_paragraph: "apart",
	// while it holds rows
	memory_pending: "apart",
	// these two go with their conversation, which keeps the project apart
	memory_running_note: "apart",
	memory_running_summary: "apart",
	memory_session: "apart",
	// permissions, and what is only about the project that is gone
	memory_flag: "goes",
	memory_grant: "goes",
	memory_map_place: "goes",
	// its own topics, while it is kept to itself: a project with facts is not joined
	memory_topic: "goes",
	// only of a project with notes or summaries, which is not joined
	memory_note_counter: "goes",
	memory_note_number: "goes",
	memory_page_cursor: "goes",
	memory_run_request: "goes",
} as const;

export class TooManyFolders extends Error {
	constructor() {
		super("too many folders");
		this.name = "TooManyFolders";
	}
}

type Entry = typeof memoryAnswer.$inferSelect;
type Project = typeof memoryProject.$inferSelect;

/**
 * `store`: the rows are kept (`keep`), or only until their facts are drawn (`facts`). `yesAt`: when the answer that lets rows
 * leave began.
 */
export type Gate =
	| {
			allowed: true;
			projectId: string;
			store: "keep" | "facts";
			yesAt: number | null;
	  }
	/** `heldBack`: the answer is the connection's own; another connection of the computer forbids. */
	| {
			allowed: false;
			answer: MemoryAnswer | null;
			heldBack?: MemoryHeldBack;
	  };

/** The reply that stops a computer's sending, with why as the gate says it. */
export const stopFor = (gate: Extract<Gate, { allowed: false }>) => ({
	stop: true as const,
	answer: gate.answer,
	...(gate.heldBack && { heldBack: gate.heldBack }),
});

/** The answers under which rows of a folder leave its computer: Yes and "Only facts". */
const sends = (answer: MemoryAnswer | null): boolean =>
	answer === "yes" || answer === "facts";

export interface Projects {
	/** The answers for these folders of this computer; an unknown one becomes a waiting project. */
	hello(deviceId: string, folders: HelloRequest["folders"]): AnswerReply[];
	/** The folders their computers could not look through, as they last said; forgotten when neod starts and said again. */
	tooLarge(): { projectId: string; deviceId: string }[];
	/** The folders of which their computers hold something back, kept in the same way. */
	waits(): { projectId: string; deviceId: string }[];
	/**
	 * The No and "Only facts" a computer remembers, said again. neod takes the stricter of the two, unless it has decided
	 * something later itself (`revision`). Only for folders a connection of this computer already has (`installation.ts`).
	 */
	hold(deviceId: string, holds: NonNullable<HelloRequest["holds"]>): void;
	/**
	 * The owner: the answer of this computer for the project counts for what its other connections sent. No answer is
	 * rewritten.
	 */
	countNow(projectId: string, deviceId: string): void;
	answer(deviceId: string, request: AnswerRequest): AnswerReply;
	/**
	 * This computer's folders that send and are not among those it named. A folder answered No is named no more by its
	 * computer, so a change made here reaches it this way.
	 */
	others(deviceId: string, named: readonly string[]): AnswerReply[];
	/**
	 * The folder's project when it is answered Yes or Only facts and open to computers: what a session of it may be told and
	 * may be asked to keep, whether or not anything can be drawn now.
	 */
	approved(
		deviceId: string,
		localId: string,
	): { id: string; name: string; answer: "yes" | "facts" } | undefined;
	/** Whether rows of this folder may be stored now. */
	gate(deviceId: string, localId: string): Gate;
	/**
	 * The answer of a computer for a project, set in the app. Returns the project it is in now: with a Yes it may have joined
	 * the one of the same repository.
	 */
	setAnswer(
		projectId: string,
		deviceId: string,
		answer: MemoryAnswer,
		older?: boolean,
	): string;
	/**
	 * The owner's answer in the app. A Yes or "Only facts" for a project under "No on all computers" lifts that block for this
	 * computer alone: every other one then says No itself. Returns the project the computer is in afterwards.
	 */
	answerInApp(
		projectId: string,
		deviceId: string,
		answer: "yes" | "facts" | "no",
	): string;
	/** Another project of the same repository, or null. */
	sameRepositoryAs(projectId: string): string | null;
	/** Makes the answers and blocks of the list of decisions hold, where the database is laxer. */
	enforce(decisions: Decision[]): void;
	/** "No on all computers", and taking it back. */
	block(projectId: string, blocked: boolean): void;
	/** "Keep to itself": nothing of the project reaches another. */
	keepApart(projectId: string, apart: boolean): void;
	/** Makes the switches hold, where the database is older than one of them. */
	enforceApart(): void;
	/** "Keep" after a computer stopped sending. Deleting is not done here. */
	keep(projectId: string, deviceId: string): void;
	grant(deviceId: string, projectId: string, granted: boolean): void;
	/** The projects a computer may search and read: those it sends, and those allowed besides. */
	visible(deviceId: string): string[];
}

export function createProjects(deps: {
	db: Db;
	clock: () => number;
	/** Writes a decision to the list beside the database. */
	record?: (decision: Decision) => void;
	/** Whether neod can draw facts now: only then is an "Only facts" folder asked for its rows. */
	takesFacts?: () => boolean;
	/** `Activity.move`: what was reported for a project that is joined into another is sealed, so its store moves it. */
	moveActivity: (from: string, into: string) => void;
	/** The switches "Keep to itself", which a restore does not bring back. */
	apart?: ApartList;
	/** A project was kept to itself or let go again: its topics and pages follow. */
	apartChanged?: (projectId: string, apart: boolean) => void;
}): Projects {
	const { db, clock } = deps;

	const projectOf = (id: string) =>
		db.select().from(memoryProject).where(eq(memoryProject.id, id)).get();
	const entryOf = (deviceId: string, localId: string) =>
		db
			.select()
			.from(memoryAnswer)
			.where(
				and(
					eq(memoryAnswer.deviceId, deviceId),
					eq(memoryAnswer.localId, localId),
				),
			)
			.get();
	const entriesIn = (projectId: string) =>
		db
			.select()
			.from(memoryAnswer)
			.where(eq(memoryAnswer.projectId, projectId))
			.all();
	const whereEntry = (entry: Entry) =>
		and(
			eq(memoryAnswer.deviceId, entry.deviceId),
			eq(memoryAnswer.localId, entry.localId),
		);
	/** Conversations, or what was imported into the project. */
	const hasSessions = (projectId: string, deviceId?: string): boolean =>
		db
			.select({ id: memorySession.id })
			.from(memorySession)
			.where(
				and(
					eq(memorySession.projectId, projectId),
					deviceId ? eq(memorySession.deviceId, deviceId) : undefined,
				),
			)
			.limit(1)
			.get() !== undefined ||
		db
			.select({ id: memoryImported.id })
			.from(memoryImported)
			.where(
				and(
					eq(memoryImported.projectId, projectId),
					deviceId ? eq(memoryImported.deviceId, deviceId) : undefined,
				),
			)
			.limit(1)
			.get() !== undefined;

	/** Facts, waiting text or pages: what a project has besides conversations, and what is never moved. */
	const hasContent = (projectId: string) =>
		hasSessions(projectId) ||
		db
			.select({ id: memoryPage.id })
			.from(memoryPage)
			.where(eq(memoryPage.projectId, projectId))
			.limit(1)
			.get() !== undefined ||
		db
			.select({ id: memoryParagraph.id })
			.from(memoryParagraph)
			.where(eq(memoryParagraph.projectId, projectId))
			.limit(1)
			.get() !== undefined ||
		db
			.select({ id: memoryFact.id })
			.from(memoryFact)
			.where(eq(memoryFact.projectId, projectId))
			.limit(1)
			.get() !== undefined ||
		db
			.select({ id: memoryPending.id })
			.from(memoryPending)
			.where(
				and(eq(memoryPending.projectId, projectId), gt(memoryPending.rows, 0)),
			)
			.limit(1)
			.get() !== undefined;

	const view = (deviceId: string, localId: string): AnswerReply => {
		settleHold(db, clock(), deviceId, localId);
		const entry = entryOf(deviceId, localId) as Entry;
		const blocked = projectOf(entry.projectId)?.blocked === true;
		const take =
			!blocked &&
			entry.answer === "facts" &&
			deps.takesFacts?.() &&
			answerInForce(db, entry.projectId, deviceId, "facts") === "facts";
		const held = heldBack(db, entry.projectId, deviceId);
		return {
			localId,
			answer: blocked ? "no" : entry.answer,
			older: blocked ? null : entry.older,
			revision: entry.revision,
			...(take ? { take: true as const } : {}),
			now: clock(),
			...(!blocked && sends(entry.answer) && entry.yesAt !== null
				? { yesAt: entry.yesAt }
				: {}),
			...(held && { heldBack: held }),
			// only the question that follows a Yes reads it
			...(entry.wasNo && sends(entry.answer) && { saidNo: true as const }),
		};
	};

	/** The start of a Yes given (or in force again) now: never the same as the one before. */
	const beginsNow = (entry: Entry) =>
		Math.max(clock(), (entry.yesAt ?? -1) + 1);

	const create = (deviceId: string, localId: string, name: string) => {
		const have = db
			.select({ id: memoryAnswer.localId })
			.from(memoryAnswer)
			.where(eq(memoryAnswer.deviceId, deviceId))
			.all();
		if (have.length >= MAX_FOLDERS) throw new TooManyFolders();
		const projectId = randomUUID();
		db.insert(memoryProject)
			.values({ id: projectId, name, createdAt: clock() })
			.run();
		db.insert(memoryAnswer).values({ projectId, deviceId, localId }).run();
		return entryOf(deviceId, localId) as Entry;
	};

	/** The other projects of this one's repository, those with something stored first, then by age. */
	const siblings = (project: Project) =>
		project.repositoryKey === null
			? []
			: db
					.select()
					.from(memoryProject)
					.where(
						and(
							eq(memoryProject.repositoryKey, project.repositoryKey),
							ne(memoryProject.id, project.id),
						),
					)
					.orderBy(asc(memoryProject.createdAt), asc(memoryProject.id))
					.all()
					.sort(
						(a, b) => Number(hasSessions(b.id)) - Number(hasSessions(a.id)),
					);

	/**
	 * A No (3) or "Only facts" (2) said of a folder, new or again: what the owner counted of that folder or its project no
	 * longer stands beyond it, and nothing counted over that very answer stands at all.
	 */
	function overtake(
		deviceId: string,
		localId: string,
		projectId: string | undefined,
		level: 2 | 3,
	) {
		const group = [...connectionsOf(db, deviceId)];
		const lifts = db
			.select()
			.from(memoryLift)
			.where(inArray(memoryLift.deviceId, group))
			.all();
		for (const lift of lifts) {
			const itself = lift.deviceId === deviceId && lift.localId === localId;
			const near =
				lift.localId === localId ||
				entryOf(lift.deviceId, lift.localId)?.projectId === projectId;
			if (!itself && !(near && lift.level < level)) continue;
			// written down before it counts: an older database must not bring the lift back
			deps.record?.({
				kind: "unlifted",
				device: lift.deviceId,
				folder: lift.localId,
				by: lift.byDevice,
				at: clock(),
			});
			db.delete(memoryLift)
				.where(
					and(
						eq(memoryLift.deviceId, lift.deviceId),
						eq(memoryLift.localId, lift.localId),
						eq(memoryLift.byDevice, lift.byDevice),
					),
				)
				.run();
		}
	}

	/**
	 * A No or "Only facts" said again goes into the list that survives a restore where a newer Yes of the same computer
	 * stands: an older database would let the owner count that one over the first saying. Once: the answer is then the
	 * newer word, so the list does not grow with every hello.
	 */
	function saidAgain(entry: Entry, answer: "no" | "facts") {
		const level = answer === "no" ? 3 : 2;
		const newer = db
			.select()
			.from(memoryAnswer)
			.where(
				inArray(memoryAnswer.deviceId, [...connectionsOf(db, entry.deviceId)]),
			)
			.all()
			.some(
				(other) =>
					other.deviceId !== entry.deviceId &&
					(other.localId === entry.localId ||
						other.projectId === entry.projectId) &&
					sends(other.answer) &&
					holdsBack(other) < level &&
					(other.takenAt ?? 0) > (entry.takenAt ?? 0),
			);
		if (newer)
			deps.record?.({
				kind: "again",
				answer,
				device: entry.deviceId,
				folder: entry.localId,
				at: clock(),
			});
	}

	/** Sets the answer on every folder of this computer in the project. `said`: somebody said it now, also if unchanged. */
	function apply(
		projectId: string,
		deviceId: string,
		answer: MemoryAnswer,
		older: boolean | undefined,
		by: "device" | "app",
		said = true,
	) {
		const blocked = projectOf(projectId)?.blocked === true;
		for (const entry of entriesIn(projectId)) {
			if (entry.deviceId !== deviceId) continue;
			if (answer === "no" || answer === "facts")
				overtake(deviceId, entry.localId, projectId, answer === "no" ? 3 : 2);
			const given = sends(answer) && entry.answer !== answer;
			// wanted older sessions belong to the Yes they were answered under
			const kept = entry.answer === "yes" ? entry.older : null;
			const wanted = answer === "yes" ? (older ?? kept) : null;
			const changed = entry.answer !== answer || entry.older !== wanted;
			const revision = entry.revision + (changed ? 1 : 0);
			if (said && !changed && (answer === "no" || answer === "facts"))
				saidAgain(entry, answer);
			// what stops sending is written down before it counts
			if (
				entry.answer !== answer &&
				(answer === "no" ||
					answer === "facts" ||
					(answer === "later" && sends(entry.answer)))
			)
				deps.record?.({
					kind: answer,
					project: projectId,
					device: deviceId,
					folder: entry.localId,
					revision,
					at: clock(),
				});
			// a Yes taken back leaves what is stored until the owner says keep or delete
			const keepPending =
				answer === "yes"
					? blocked && entry.keepPending
					: entry.keepPending ||
						(entry.answer === "yes" &&
							(answer === "no" || answer === "facts") &&
							hasSessions(projectId, deviceId));
			db.update(memoryAnswer)
				.set({
					answer,
					older: wanted,
					// "later" decides nothing about what was held back
					...(answer === "later" ? {} : { held: null }),
					...(given ? { yesAt: beginsNow(entry) } : {}),
					keepPending,
					folder: answer === "no" ? null : entry.folder,
					...(changed ? { revision, decidedAt: clock(), decidedIn: by } : {}),
					...(changed || said ? { takenAt: clock() } : {}),
					...(by === "app" && said ? { appAt: clock() } : {}),
				})
				.where(whereEntry(entry))
				.run();
		}
	}

	/** `from` has no content (`hasContent`). What else hangs on it: `ON_JOIN`. */
	function join(from: string, into: string) {
		deps.moveActivity(from, into);
		db.update(memoryAnswer)
			.set({ projectId: into })
			.where(eq(memoryAnswer.projectId, from))
			.run();
		// a block the owner took over still names a paragraph of `from`: it is of `into` now
		db.update(memoryParagraphOrigin)
			.set({ projectId: into })
			.where(eq(memoryParagraphOrigin.projectId, from))
			.run();
		// and what the owner took off stays off
		db.update(memoryParagraphOff)
			.set({ projectId: into })
			.where(eq(memoryParagraphOff.projectId, from))
			.run();
		db.update(memoryNoteCall)
			.set({ projectId: into })
			.where(eq(memoryNoteCall.projectId, from))
			.run();
		db.update(memoryNotePause)
			.set({ projectId: into })
			.where(eq(memoryNotePause.projectId, from))
			.run();
		// which project a shared file came from
		db.update(memoryAgentFile)
			.set({ projectId: into })
			.where(eq(memoryAgentFile.projectId, from))
			.run();
		db.update(memoryAgentVersion)
			.set({ projectId: into })
			.where(eq(memoryAgentVersion.projectId, from))
			.run();
		// an OK to see `from` is none to see what `into` holds: those of `from` go with it
		db.delete(memoryProject).where(eq(memoryProject.id, from)).run();
	}

	/**
	 * After a computer's answer became Yes: its project moves into the one of the same repository, if it has nothing stored.
	 * Content is never moved, a blocked project is never joined, nor one another computer said No to. Returns the project the
	 * computer is in now.
	 */
	function tryJoin(
		projectId: string,
		deviceId: string,
		older: boolean | undefined,
		by: "device" | "app",
	): string {
		const own = projectOf(projectId) as Project;
		if (own.blocked || hasContent(own.id)) return own.id;
		const target = siblings(own).find((other) => {
			const entries = entriesIn(other.id);
			return (
				!other.blocked &&
				// one kept to itself takes nothing with it into one that is not
				(other.apart || !own.apart) &&
				!entries.some((e) => e.deviceId !== deviceId && e.answer === "no") &&
				// two Yes make one project; before that they stay apart
				(entries.some((e) => e.answer === "yes") ||
					entries.every((e) => e.deviceId === deviceId))
			);
		});
		if (!target) return own.id;
		join(own.id, target.id);
		apply(target.id, deviceId, "yes", older, by, false);
		return target.id;
	}

	/** Sets one project's block, writes it down and tells its computers (their revisions rise). */
	function setBlocked(project: Project, blocked: boolean, note: boolean) {
		if (project.blocked === blocked) return;
		const entries = entriesIn(project.id);
		// one moment for the whole change: a Yes that starts anew below is never older than the record of it
		const at = clock();
		if (note && blocked)
			deps.record?.({
				kind: "blocked",
				project: project.id,
				folders: entries.map((e) => ({
					device: e.deviceId,
					folder: e.localId,
				})),
				at,
			});
		db.update(memoryProject)
			.set({ blocked })
			.where(eq(memoryProject.id, project.id))
			.run();
		for (const entry of entries) {
			const yes = entry.answer === "yes";
			db.update(memoryAnswer)
				.set({
					revision: entry.revision + 1,
					older: null,
					// a block that ends starts the Yes or "Only facts" anew
					...(!blocked && sends(entry.answer)
						? { yesAt: beginsNow(entry) }
						: {}),
					keepPending: !yes
						? entry.keepPending
						: blocked && hasSessions(project.id, entry.deviceId),
				})
				.where(whereEntry(entry))
				.run();
		}
		// an end of a block never loosens a database, so it may be written after
		if (note && !blocked)
			deps.record?.({ kind: "unblocked", project: project.id, at });
	}

	/**
	 * A block that ended after the database was saved: what was written while it lasted stays on the computer, so a Yes
	 * older than the end of the block starts there.
	 */
	function startAnew(entries: Entry[], at: number) {
		for (const entry of entries) {
			if (!sends(entry.answer) || (entry.yesAt ?? 0) >= at) continue;
			db.update(memoryAnswer)
				.set({ yesAt: at, older: null, revision: entry.revision + 1 })
				.where(whereEntry(entry))
				.run();
		}
	}

	/** The project and, if it has a repository, every other project of it. */
	function block(projectId: string, blocked: boolean, note: boolean) {
		const project = projectOf(projectId);
		if (!project) throw new NeoError("NOT_FOUND", "No such project");
		const all = [project, ...siblings(project)];
		for (const each of all) setBlocked(each, blocked, note);
		if (blocked) return;
		// a computer whose answer is Yes again may now join
		for (const each of all)
			for (const { deviceId, localId, answer } of entriesIn(each.id)) {
				// asked again: an earlier turn may have moved this folder
				const now = entryOf(deviceId, localId);
				if (answer === "yes" && now)
					tryJoin(now.projectId, deviceId, undefined, "app");
			}
	}

	function setApart(project: Project, apart: boolean) {
		if (project.apart === apart) return;
		db.update(memoryProject)
			.set({ apart })
			.where(eq(memoryProject.id, project.id))
			.run();
		deps.apartChanged?.(project.id, apart);
	}

	/** A project is kept to itself where another of its repository is, or where a restore forgot that its folder was. */
	function keptTogether(projectId: string, deviceId: string, localId: string) {
		const project = projectOf(projectId) as Project;
		const all = [project, ...siblings(project)];
		if (
			!all.some((p) => p.apart) &&
			deps.apart?.folder(deviceId, localId) !== true
		)
			return;
		for (const each of all) {
			if (each.apart) continue;
			// noted, so that it holds after a restore also for this folder; it only tightens, so a failure stops nothing
			deps.apart?.record({
				project: each.id,
				folders: [{ device: deviceId, folder: localId }],
				apart: true,
				at: clock(),
			});
			setApart(each, true);
		}
	}

	/** "Keep to itself" for a project and every other of its repository; noted before anything changes. */
	function keepApart(projectId: string, apart: boolean) {
		const project = projectOf(projectId);
		if (!project) throw new NeoError("NOT_FOUND", "No such project");
		const all = [project, ...siblings(project)];
		const folders = all.flatMap((each) =>
			entriesIn(each.id).map((e) => ({
				device: e.deviceId,
				folder: e.localId,
			})),
		);
		const at = clock();
		for (const each of all)
			if (
				deps.apart &&
				!deps.apart.record({ project: each.id, folders, apart, at })
			)
				throw new NeoError(
					"UNAVAILABLE",
					"This cannot be noted down, so nothing was changed",
				);
		for (const each of all) setApart(each, apart);
	}

	/** After a restore: what was kept to itself is so again. It only ever tightens. */
	function enforceApart() {
		for (const entry of deps.apart?.last() ?? []) {
			if (!entry.apart) continue;
			const ids = new Set([entry.project]);
			for (const { device, folder } of entry.folders) {
				const found = entryOf(device, folder);
				if (found && deps.apart?.folder(device, folder) === true)
					ids.add(found.projectId);
			}
			for (const id of ids) {
				const project = projectOf(id);
				if (!project) continue;
				for (const each of [project, ...siblings(project)])
					setApart(projectOf(each.id) as Project, true);
			}
		}
	}

	/** What a computer last said of some of its folders. */
	const noted = () => {
		const folders = new Map<string, { deviceId: string; localId: string }>();
		return {
			note(deviceId: string, localId: string, is: boolean) {
				const key = `${deviceId} ${localId}`;
				if (is) folders.set(key, { deviceId, localId });
				else folders.delete(key);
			},
			/** Those with a Yes or "Only facts". */
			list: () =>
				[...folders.values()].flatMap(({ deviceId, localId }) => {
					const entry = entryOf(deviceId, localId);
					return entry && sends(entry.answer)
						? [{ projectId: entry.projectId, deviceId }]
						: [];
				}),
		};
	};
	const large = noted();
	const waiting = noted();

	return {
		hello: (deviceId, folders) =>
			db.transaction(() => {
				for (const { localId, name, tooLarge, waits } of folders) {
					if (!entryOf(deviceId, localId)) create(deviceId, localId, name);
					large.note(deviceId, localId, tooLarge === true);
					waiting.note(deviceId, localId, waits === true);
				}
				return folders.map(({ localId }) => view(deviceId, localId));
			}),

		tooLarge: large.list,
		waits: waiting.list,

		hold(deviceId, holds) {
			if (holds.length === 0) return;
			db.transaction(() => {
				const group = [...connectionsOf(db, deviceId)];
				for (const { localId, answer, revision, age } of holds) {
					let entry = entryOf(deviceId, localId);
					const made = !entry;
					const level = answer === "no" ? 3 : 2;
					overtake(deviceId, localId, entry?.projectId, level);
					const given = Math.max(0, clock() - age);
					// the owner answered in neod after the computer did: that stands
					const settled = db
						.select({ at: memoryAnswer.appAt })
						.from(memoryAnswer)
						.where(
							and(
								eq(memoryAnswer.localId, localId),
								inArray(memoryAnswer.deviceId, group),
								gt(memoryAnswer.appAt, given),
							),
						)
						.get();
					if (!entry) {
						if (settled) continue;
						// the project of another connection's same folder, one with conversations first
						const known = db
							.select()
							.from(memoryAnswer)
							.where(
								and(
									eq(memoryAnswer.localId, localId),
									inArray(memoryAnswer.deviceId, group),
								),
							)
							.orderBy(desc(memoryAnswer.decidedAt))
							.all()
							.sort(
								(a, b) =>
									Number(hasSessions(b.projectId)) -
									Number(hasSessions(a.projectId)),
							)[0];
						if (!known) continue;
						const have = db
							.select({ id: memoryAnswer.localId })
							.from(memoryAnswer)
							.where(eq(memoryAnswer.deviceId, deviceId))
							.all();
						if (have.length >= MAX_FOLDERS) continue;
						db.insert(memoryAnswer)
							.values({ projectId: known.projectId, deviceId, localId })
							.run();
						entry = entryOf(deviceId, localId) as Entry;
					}
					// said again: as new as now, for what was said before what
					if (holdsBack(entry) >= level) {
						saidAgain(entry, answer);
						db.update(memoryAnswer)
							.set({ takenAt: clock() })
							.where(whereEntry(entry))
							.run();
						continue;
					}
					// what neod has decided since counts
					if (settled || (!made && entry.revision >= revision)) continue;
					const next = Math.max(revision, entry.revision + 1);
					const decided = {
						revision: next,
						decidedAt: given,
						decidedIn: "device" as const,
						takenAt: clock(),
					};
					// "Only facts" where no Yes stands holds back, and lets nothing leave the computer
					if (answer === "facts" && entry.answer !== "yes") {
						db.update(memoryAnswer)
							.set({ ...decided, held: "facts" })
							.where(whereEntry(entry))
							.run();
						continue;
					}
					deps.record?.({
						kind: answer,
						project: entry.projectId,
						device: deviceId,
						folder: localId,
						revision: next,
						at: clock(),
					});
					db.update(memoryAnswer)
						.set({
							...decided,
							answer,
							older: null,
							held: null,
							folder: answer === "no" ? null : entry.folder,
							keepPending:
								entry.keepPending ||
								(entry.answer === "yes" &&
									hasSessions(entry.projectId, deviceId)),
						})
						.where(whereEntry(entry))
						.run();
				}
				settleHolds(db, clock());
			});
		},

		countNow(projectId, deviceId) {
			db.transaction(() => {
				const project = projectOf(projectId);
				const own = entriesIn(projectId).filter((e) => e.deviceId === deviceId);
				if (!project || own.length === 0)
					throw new NeoError(
						"NOT_FOUND",
						"This computer has no folder in the project",
					);
				if (project.blocked)
					throw new NeoError(
						"CONFLICT",
						"The project is under No on all computers",
					);
				const device = db
					.select({ revokedAt: memoryDevice.revokedAt })
					.from(memoryDevice)
					.where(eq(memoryDevice.id, deviceId))
					.get();
				if (device?.revokedAt !== null)
					throw new NeoError("CONFLICT", "This connection was removed");
				const now = Math.max(...own.map(holdsBack));
				if (now === 0)
					throw new NeoError(
						"INVALID",
						"This computer has not answered for the project",
					);
				// no click counts anything over a block
				if (heldBack(db, projectId, deviceId)?.answer === "blocked")
					throw new NeoError(
						"CONFLICT",
						"A project of this computer is under No on all computers",
					);
				// when neod took the answer in that is to count; unknown counts as long ago
				const said = Math.min(
					...own.filter((e) => holdsBack(e) === now).map((e) => e.takenAt ?? 0),
				);
				const group = connectionsOf(db, deviceId);
				const entries = db
					.select()
					.from(memoryAnswer)
					.where(inArray(memoryAnswer.deviceId, [...group]))
					.all();
				const folders = new Set(
					entries
						.filter((e) => e.projectId === projectId)
						.map((e) => e.localId),
				);
				for (const entry of entries) {
					if (
						entry.deviceId === deviceId ||
						!(entry.projectId === projectId || folders.has(entry.localId)) ||
						projectOf(entry.projectId)?.blocked !== false ||
						holdsBack(entry) <= now
					)
						continue;
					// only what was said before it: a later No, or one of the same moment, holds
					if ((entry.takenAt ?? said) >= said)
						throw new NeoError(
							"CONFLICT",
							`This computer said ${holdsBack(entry) === 3 ? "No" : '"Only facts"'} after that answer`,
						);
					const lift = { level: now, revision: entry.revision };
					deps.record?.({
						kind: "lifted",
						device: entry.deviceId,
						folder: entry.localId,
						by: deviceId,
						level: now === 1 ? 1 : 2,
						at: clock(),
					});
					db.insert(memoryLift)
						.values({
							deviceId: entry.deviceId,
							localId: entry.localId,
							byDevice: deviceId,
							...lift,
						})
						.onConflictDoUpdate({
							target: [
								memoryLift.deviceId,
								memoryLift.localId,
								memoryLift.byDevice,
							],
							set: lift,
						})
						.run();
				}
				settleHolds(db, clock());
			});
		},

		answer: (deviceId, request) =>
			db.transaction(() => {
				const { localId, answer } = request;
				const entry =
					entryOf(deviceId, localId) ?? create(deviceId, localId, request.name);
				const own = projectOf(entry.projectId) as Project;
				const key = request.repository
					? repositoryKey(request.repository)
					: null;
				if (
					key &&
					own.repositoryKey === null &&
					(answer === "yes" || answer === "facts")
				) {
					db.update(memoryProject)
						.set({ repositoryKey: key })
						.where(eq(memoryProject.id, own.id))
						.run();
					// Blocked folder or blocked repository: from here on all projects of the repository are.
					const now = { ...own, repositoryKey: key };
					if (now.blocked || siblings(now).some((other) => other.blocked))
						block(own.id, true, true);
				}
				// before a join: a folder that was kept to itself moves into no project that is not
				keptTogether(own.id, deviceId, localId);
				apply(own.id, deviceId, answer, request.older, "device");
				if (request.folder !== undefined)
					db.update(memoryAnswer)
						.set({ folder: request.folder })
						.where(whereEntry(entry))
						.run();
				if (answer === "yes")
					tryJoin(own.id, deviceId, request.older, "device");
				settleHolds(db, clock());
				return view(deviceId, localId);
			}),

		others(deviceId, named) {
			const skip = new Set(named);
			return db
				.select()
				.from(memoryAnswer)
				.where(eq(memoryAnswer.deviceId, deviceId))
				.orderBy(desc(memoryAnswer.decidedAt))
				.all()
				.filter(
					(entry) =>
						!skip.has(entry.localId) &&
						sends(entry.answer) &&
						projectOf(entry.projectId)?.blocked === false,
				)
				.slice(0, MEMORY_FOLDERS_MAX)
				.map((entry) => view(deviceId, entry.localId));
		},

		approved(deviceId, localId) {
			const entry = entryOf(deviceId, localId);
			if (!entry) return;
			const project = projectOf(entry.projectId);
			if (project?.blocked !== false) return;
			const answer = answerInForce(db, project.id, deviceId, entry.answer);
			if (answer !== "yes" && answer !== "facts") return;
			return { id: project.id, name: project.name, answer };
		},

		gate(deviceId, localId) {
			settleHold(db, clock(), deviceId, localId);
			const entry = entryOf(deviceId, localId);
			if (!entry) return { allowed: false, answer: null };
			if (projectOf(entry.projectId)?.blocked !== false)
				return { allowed: false, answer: "no" };
			const { projectId, yesAt } = entry;
			const held = heldBack(db, projectId, deviceId);
			if (held) return { allowed: false, answer: entry.answer, heldBack: held };
			const answer = answerInForce(db, projectId, deviceId, entry.answer);
			if (answer === "yes")
				return { allowed: true, projectId, store: "keep", yesAt };
			return answer === "facts" && deps.takesFacts?.()
				? { allowed: true, projectId, store: "facts", yesAt }
				: { allowed: false, answer };
		},

		setAnswer: (projectId, deviceId, answer, older) =>
			db.transaction(() => {
				if (!entriesIn(projectId).some((e) => e.deviceId === deviceId))
					throw new NeoError(
						"NOT_FOUND",
						"This computer has no folder in the project",
					);
				apply(projectId, deviceId, answer, older, "app");
				const now =
					answer === "yes"
						? tryJoin(projectId, deviceId, older, "app")
						: projectId;
				settleHolds(db, clock());
				return now;
			}),

		answerInApp(projectId, deviceId, answer) {
			return db.transaction(() => {
				const project = projectOf(projectId);
				const own = entriesIn(projectId).find((e) => e.deviceId === deviceId);
				if (!project || !own)
					throw new NeoError(
						"NOT_FOUND",
						"This computer has no folder in the project",
					);
				if (!project.blocked || answer === "no") {
					apply(projectId, deviceId, answer, undefined, "app");
					const now =
						answer === "yes"
							? tryJoin(projectId, deviceId, undefined, "app")
							: projectId;
					settleHolds(db, clock());
					return now;
				}
				for (const each of [project, ...siblings(project)])
					for (const other of new Set(
						entriesIn(each.id).map((e) => e.deviceId),
					))
						if (other !== deviceId)
							apply(each.id, other, "no", undefined, "app");
				apply(projectId, deviceId, answer, undefined, "app");
				block(projectId, false, true);
				settleHolds(db, clock());
				return (entryOf(deviceId, own.localId) as Entry).projectId;
			});
		},

		sameRepositoryAs(projectId) {
			const project = projectOf(projectId);
			return project ? (siblings(project)[0]?.id ?? null) : null;
		},

		enforce(decisions) {
			db.transaction(() => {
				/** The strictest answer of each folder: the one with the highest revision. */
				const answers = new Map<
					string,
					Extract<Decision, { kind: "no" | "facts" | "later" }>
				>();
				/** The last word on each project: blocked or not. */
				const blocks = new Map<string, Decision>();
				/** The last word on each OK to see a project: given or taken back. */
				const grants = new Map<
					string,
					Extract<Decision, { kind: "granted" | "ungranted" }>
				>();
				/** The folders each project had when it was blocked. */
				const held = new Map<string, { device: string; folder: string }[]>();
				/** The last word on each lift. */
				const lifted = new Map<
					string,
					Extract<Decision, { kind: "lifted" | "unlifted" }>
				>();
				/** The last time each No or "Only facts" was said again. */
				const again = new Map<string, Extract<Decision, { kind: "again" }>>();
				for (const d of decisions) {
					if (d.kind === "again") again.set(`${d.device} ${d.folder}`, d);
					else if (d.kind === "lifted" || d.kind === "unlifted")
						lifted.set(`${d.device} ${d.folder} ${d.by}`, d);
					else if (
						d.kind === "no" ||
						d.kind === "facts" ||
						d.kind === "later"
					) {
						const key = `${d.device} ${d.folder}`;
						if ((answers.get(key)?.revision ?? -1) < d.revision)
							answers.set(key, d);
					} else if (d.kind === "blocked" || d.kind === "unblocked") {
						blocks.set(d.project, d);
						if (d.kind === "blocked") held.set(d.project, d.folders);
					} else if (d.kind === "granted" || d.kind === "ungranted")
						grants.set(`${d.device} ${d.project}`, d);
				}
				// only taken back: an older database never gains an OK from the list
				for (const d of grants.values())
					if (d.kind === "ungranted")
						db.delete(memoryGrant)
							.where(
								and(
									eq(memoryGrant.deviceId, d.device),
									eq(memoryGrant.projectId, d.project),
								),
							)
							.run();
				for (const d of answers.values()) {
					const entry = entryOf(d.device, d.folder);
					// a database as new as the decision knows it, and what came after it
					if (!entry || entry.revision >= d.revision) continue;
					db.update(memoryAnswer)
						.set({
							answer: d.kind,
							older: null,
							revision: d.revision,
							decidedAt: d.at,
							takenAt: d.at,
							keepPending:
								entry.keepPending ||
								(entry.answer === "yes" &&
									d.kind !== "later" &&
									hasSessions(entry.projectId, d.device)),
							folder: d.kind === "no" ? null : entry.folder,
						})
						.where(whereEntry(entry))
						.run();
				}
				// said again after the older database was saved: as new as that
				for (const d of again.values()) {
					const entry = entryOf(d.device, d.folder);
					if (
						!entry ||
						holdsBack(entry) < (d.answer === "no" ? 3 : 2) ||
						(entry.takenAt ?? 0) >= d.at
					)
						continue;
					db.update(memoryAnswer)
						.set({ takenAt: d.at })
						.where(whereEntry(entry))
						.run();
				}
				// an older database never counts more from the list: a lift it has goes, or counts as far as it did last
				for (const d of lifted.values()) {
					const lift = and(
						eq(memoryLift.deviceId, d.device),
						eq(memoryLift.localId, d.folder),
						eq(memoryLift.byDevice, d.by),
					);
					if (d.kind === "unlifted") db.delete(memoryLift).where(lift).run();
					else
						db.update(memoryLift)
							.set({ level: d.level })
							.where(and(lift, lt(memoryLift.level, d.level)))
							.run();
				}
				for (const d of blocks.values()) {
					if (d.kind !== "blocked" && d.kind !== "unblocked") continue;
					// the project, and wherever its folders sit in this database
					const ids = new Set([d.project]);
					for (const { device, folder } of held.get(d.project) ?? []) {
						const entry = entryOf(device, folder);
						if (entry) ids.add(entry.projectId);
					}
					for (const id of ids) {
						if (!projectOf(id)) continue;
						if (d.kind === "blocked") block(id, true, false);
						else startAnew(entriesIn(id), d.at);
					}
					// and the folder on every other connection of those computers, which the block held too
					if (d.kind === "unblocked")
						for (const { device, folder } of held.get(d.project) ?? [])
							startAnew(
								[...connectionsOf(db, device)].flatMap(
									(other) => entryOf(other, folder) ?? [],
								),
								d.at,
							);
				}
				settleHolds(db, clock());
			});
		},

		block: (projectId, blocked) =>
			db.transaction(() => {
				block(projectId, blocked, true);
				settleHolds(db, clock());
			}),

		keepApart: (projectId, apart) =>
			db.transaction(() => keepApart(projectId, apart)),

		enforceApart: () => db.transaction(() => enforceApart()),

		keep(projectId, deviceId) {
			db.update(memoryAnswer)
				.set({ keepPending: false })
				.where(
					and(
						eq(memoryAnswer.projectId, projectId),
						eq(memoryAnswer.deviceId, deviceId),
					),
				)
				.run();
		},

		grant(deviceId, projectId, granted) {
			const decision = { project: projectId, device: deviceId, at: clock() };
			// what closes is written down before it counts, what opens afterwards
			if (!granted) deps.record?.({ kind: "ungranted", ...decision });
			if (granted)
				db.insert(memoryGrant)
					.values({ deviceId, projectId })
					.onConflictDoNothing()
					.run();
			else
				db.delete(memoryGrant)
					.where(
						and(
							eq(memoryGrant.deviceId, deviceId),
							eq(memoryGrant.projectId, projectId),
						),
					)
					.run();
			if (granted) deps.record?.({ kind: "granted", ...decision });
		},

		visible(deviceId) {
			const sends = db
				.select({ id: memoryProject.id })
				.from(memoryAnswer)
				.innerJoin(memoryProject, eq(memoryProject.id, memoryAnswer.projectId))
				.where(
					and(
						eq(memoryAnswer.deviceId, deviceId),
						inArray(memoryAnswer.answer, ["yes", "facts"]),
						eq(memoryProject.blocked, false),
					),
				)
				.all();
			const granted = db
				.select({ id: memoryGrant.projectId })
				.from(memoryGrant)
				.where(eq(memoryGrant.deviceId, deviceId))
				.all();
			return [...new Set([...sends, ...granted].map((row) => row.id))];
		},
	};
}
