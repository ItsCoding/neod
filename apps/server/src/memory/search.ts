import {
	formatAddress,
	type MemoryAppSearchReply,
	type MemoryKind,
	type MemoryNote,
	type MemoryRunningSummary,
	type MemorySearchRequest,
	NeoError,
	type Passage,
} from "@neo/shared";
import { and, eq, inArray, ne, or } from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	memoryAnswer,
	memoryGrant,
	memoryImported,
	memoryProject,
	memorySession,
} from "../db/schema.js";
import { apartUnknown } from "./apart-list.js";
import { CHAT_DOCS, docId, FACT_DOCS, notesDocs, PAGE_DOCS } from "./docs.js";
import { factDevice } from "./facts/store.js";
import { type IndexClient, IndexDown } from "./index/client.js";
import { passageOf } from "./index/join.js";
import type { Hit } from "./index/store.js";
import { wordsForSearch } from "./index/words.js";
import { answerInForce, saidByComputer } from "./installation.js";
import type { Projects } from "./projects.js";

// A search of the stored conversations. The index ranks pieces; who may see them, what still exists and what a result says
// about its conversation is decided here, from the database.

const PAGE = 20;
/** The other matches of one conversation. */
const MORE = 50;

/** The projects a search may see. Null: every one, which is the owner's. */
export interface SearchScope {
	projects: string[] | null;
	/** A computer's: in these of the projects it sees only what it sent itself. */
	own?: { device: string; projects: string[] };
	/**
	 * A computer's: what the answer of the computer that sent something lets Claude Code be given of it. The owner's and the
	 * Assistant's scopes have none: they find everything.
	 */
	given?: (project: string, device: string) => Given;
}

/** Of what came from one computer into one project. */
export type Given = "all" | "facts" | "nothing";

/**
 * The owner's rule for what neod gives to Claude Code, on any computer, of what came from `device`: once that computer's
 * answer for the project is No, nothing of it; while it is "Only facts", its facts and no words of its conversations. A
 * computer connected again says it for what it sent before (`installation.ts`).
 */
export function givenBy(db: Db, project: string, device: string): Given {
	return saidByComputer(db, project, device);
}

/**
 * Whether the scope shows what `device` sent into `project`; no device: what no computer sent (typed in neod, say). `what`:
 * a fact, or words of its conversations (rows, passages, titles, notes, summaries, commits).
 */
export const showsFrom = (
	scope: SearchScope,
	project: string,
	device: string | undefined,
	what: "words" | "fact" = "words",
) => {
	if (scope.projects !== null && !scope.projects.includes(project))
		return false;
	if (scope.own?.projects.includes(project) && device !== scope.own.device)
		return false;
	if (device === undefined || !scope.given) return true;
	const given = scope.given(project, device);
	return given === "all" || (given === "facts" && what === "fact");
};

/**
 * Whether another computer has a folder in the project or content in it. Only then is there something that may be
 * closed to `device`.
 */
export function othersIn(db: Db, project: string, device: string): boolean {
	const answer = db
		.select({ device: memoryAnswer.deviceId })
		.from(memoryAnswer)
		.where(
			and(
				eq(memoryAnswer.projectId, project),
				ne(memoryAnswer.deviceId, device),
			),
		)
		.limit(1)
		.get();
	const session = db
		.select({ device: memorySession.deviceId })
		.from(memorySession)
		.where(
			and(
				eq(memorySession.projectId, project),
				ne(memorySession.deviceId, device),
			),
		)
		.limit(1)
		.get();
	// an imported note can be in a project its computer has neither a folder nor a conversation in
	const imported = db
		.select({ device: memoryImported.deviceId })
		.from(memoryImported)
		.where(
			and(
				eq(memoryImported.projectId, project),
				ne(memoryImported.deviceId, device),
			),
		)
		.limit(1)
		.get();
	return (
		answer !== undefined || session !== undefined || imported !== undefined
	);
}

/**
 * The name of a project as the scope may know it: a project that other computers share carries the name one of them gave
 * it.
 */
export function shownName(
	scope: SearchScope,
	project: { id: string; name: string },
): string {
	// narrowed to what it sent: others are in it, and one of them may have named it
	return scope.own?.projects.includes(project.id)
		? "shared project"
		: project.name;
}

/** Whether this computer works in the project: an answer of Yes or "Only facts" of its own that is in force. */
function worksIn(db: Db, project: string, device: string): boolean {
	return db
		.select({ answer: memoryAnswer.answer })
		.from(memoryAnswer)
		.where(
			and(
				eq(memoryAnswer.projectId, project),
				eq(memoryAnswer.deviceId, device),
			),
		)
		.all()
		.some(({ answer }) => {
			const now = answerInForce(db, project, device, answer);
			return now === "yes" || now === "facts";
		});
}

/**
 * Whose topic names a scope may be told: of a project it sees as a whole. A name can come from any fact of its project,
 * so one of which only the computer's own facts show does not count.
 */
export const topicSight = (scope: SearchScope): string[] | null =>
	scope.projects === null
		? null
		: scope.projects.filter((id) => !scope.own?.projects.includes(id));

/**
 * What a computer may search: what it sends and what it was given, and nothing that is closed to all computers. Of a
 * project that others are in and it was not given, it sees only what it sent: that it sends to it says nothing, since
 * anyone with a connected computer can claim a repository's address. A project kept to itself is seen only by a session
 * that runs in it: `from`, the project the asking session is in, where the computer says one.
 */
export function deviceScope(
	db: Db,
	projects: Pick<Projects, "visible">,
	deviceId: string,
	from?: string,
): SearchScope {
	// the switches cannot be read: every project counts as kept to itself
	const unknown = apartUnknown(db);
	const closed = new Set(
		db
			.select({
				id: memoryProject.id,
				blocked: memoryProject.blocked,
				apart: memoryProject.apart,
			})
			.from(memoryProject)
			.where(
				unknown
					? undefined
					: or(eq(memoryProject.blocked, true), eq(memoryProject.apart, true)),
			)
			.all()
			.filter(
				(p) => p.blocked || !(p.id === from && worksIn(db, p.id, deviceId)),
			)
			.map((p) => p.id),
	);
	const visible = projects.visible(deviceId).filter((id) => !closed.has(id));
	const given = new Set(
		db
			.select({ id: memoryGrant.projectId })
			.from(memoryGrant)
			.where(eq(memoryGrant.deviceId, deviceId))
			.all()
			.map((g) => g.id),
	);
	return {
		projects: visible,
		given: (project, device) => givenBy(db, project, device),
		own: {
			device: deviceId,
			projects: visible.filter(
				(id) => !given.has(id) && othersIn(db, id, deviceId),
			),
		},
	};
}

/** The scope narrowed to the project that is asked for. */
const narrowed = (scope: SearchScope, one: string | undefined): SearchScope => {
	const { projects } = scope;
	if (one === undefined) return scope;
	return {
		...scope,
		projects: projects === null || projects.includes(one) ? [one] : [],
	};
};

/** One ranking after the other, by place: the scores of two answers cannot be compared. */
function interleave<T>(lists: T[][]): T[] {
	const merged: T[] = [];
	const longest = Math.max(0, ...lists.map((list) => list.length));
	for (let at = 0; at < longest; at++)
		for (const list of lists) if (at < list.length) merged.push(list[at] as T);
	return merged;
}

function offsetOf(cursor: string | undefined) {
	if (cursor === undefined) return 0;
	const match = /^o(\d{1,4})$/.exec(cursor);
	if (!match) throw new NeoError("INVALID", "Not a page of a search");
	return Number(match[1]);
}

type Found = NonNullable<MemoryAppSearchReply["facts"]>[number];
export type FoundPage = NonNullable<MemoryAppSearchReply["pages"]>[number] & {
	project: string;
};

/** The facts, chats, notes, summaries and page paragraphs the index finds, as the database has them now. */
export interface SearchDocs {
	fact(id: string): Found | undefined;
	chat(id: string): { title: string; at: number } | undefined;
	note(id: string): MemoryNote | null;
	summary(id: string): MemoryRunningSummary | null;
	/** The page that shows this paragraph; undefined: it is on none now (taken out, put away, not true any more). */
	page?(paragraph: string):
		| {
				page: string;
				noteId: string;
				title: string | null;
				project: string;
		  }
		| undefined;
}

/** A running note or a session's summary that matches. */
export type FoundNote =
	| { type: "note"; note: MemoryNote }
	| { type: "summary"; summary: MemoryRunningSummary };

/** What a search of the notes asks: of a conversation search's request, what applies to them. */
export type NotesQuery = Pick<
	MemorySearchRequest,
	"q" | "also" | "project" | "device" | "since" | "until"
>;

const FACTS_SHOWN = 10;
const CHATS_SHOWN = 20;
const NOTES_SHOWN = 20;
const PAGES_SHOWN = 10;

export interface Search {
	/**
	 * `scope` is asked before the index and again for every result, so that what is closed or given up meanwhile is not
	 * shown. Throws `IndexDown`. Facts and Assistant chats are given to the owner's scope only (every project).
	 */
	search(
		request: MemorySearchRequest,
		scope: () => SearchScope,
	): Promise<MemoryAppSearchReply>;
	/**
	 * The running notes and summaries that match, the best first: of each only what `scope` shows of its conversation, asked
	 * before the index and again for every result. Throws `IndexDown`.
	 */
	notes(request: NotesQuery, scope: () => SearchScope): Promise<FoundNote[]>;
	/** The pages that match, the best paragraph of each. The owner's alone: the caller says who asks. */
	pages(
		request: Pick<MemorySearchRequest, "q" | "also" | "project">,
	): Promise<FoundPage[]>;
	/** Starts the index and its model. Never rejects. */
	warm(): Promise<void>;
}

export function createSearch(deps: {
	db: Db;
	client: Pick<IndexClient, "call" | "down">;
	/** The sessions that are being deleted. */
	going(): ReadonlySet<string>;
	rebuilding(): boolean;
	/** False until the index was compared with the database: it may hold what the database no longer has. */
	ready?: () => boolean;
	/** The index holds facts and chats too. */
	docs?: SearchDocs;
}): Search {
	const { db, client } = deps;

	/** Every project of conversations: asked by name, so that the facts and chats do not crowd the conversations out. */
	const conversationProjects = () =>
		db
			.select({ id: memoryProject.id })
			.from(memoryProject)
			.all()
			.map((p) => p.id);

	async function notesFound(
		docs: SearchDocs,
		request: NotesQuery,
		scope: () => SearchScope,
	): Promise<FoundNote[]> {
		const { q, also, device, since, until } = request;
		const asked = narrowed(scope(), request.project);
		const all = asked.projects ?? conversationProjects();
		const { own } = asked;
		// what only its own sender sees is asked for apart, so that the others' matches do not crowd it out
		const mine = all.filter((id) => own?.projects.includes(id));
		const open = all.filter((id) => !mine.includes(id));
		const ask = async (projects: string[], of: string | undefined) =>
			projects.length === 0
				? []
				: ((
						await client.call({
							op: "search",
							q,
							also,
							filter: {
								projects: projects.map(notesDocs),
								device: of,
								since,
								until,
							},
						})
					).hits ?? []);
		const lists = [await ask(open, device)];
		if (own && (device === undefined || device === own.device))
			lists.push(await ask(mine, own.device));
		// again, as things are at the moment of the answer
		const now = narrowed(scope(), request.project);
		const going = deps.going();
		const seen = new Set<string>();
		return interleave(lists).flatMap((hit): FoundNote[] => {
			if (seen.has(hit.session)) return [];
			seen.add(hit.session);
			const id = docId(hit.session);
			const note = hit.session.startsWith("note_") ? docs.note(id) : null;
			const summary = note ? null : docs.summary(id);
			const found = note ?? summary;
			if (
				!found ||
				(found.session !== null && going.has(found.session)) ||
				!showsFrom(now, found.project, found.device) ||
				(device !== undefined && found.device !== device)
			)
				return [];
			return note
				? [{ type: "note", note }]
				: [{ type: "summary", summary: summary as MemoryRunningSummary }];
		});
	}

	/** The paragraphs that match, one for each page, for the owner. */
	async function pageHits(
		docs: SearchDocs,
		request: Pick<
			MemorySearchRequest,
			"q" | "also" | "project" | "since" | "until"
		>,
		words: string[],
	): Promise<FoundPage[]> {
		const { q, also, project, since, until } = request;
		if (!docs.page) return [];
		const hits =
			(
				await client.call({
					op: "search",
					q,
					also,
					filter: { projects: [PAGE_DOCS], since, until },
				})
			).hits ?? [];
		const found = new Map<string, FoundPage>();
		for (const hit of hits) {
			const on = docs.page(docId(hit.session));
			if (
				on &&
				!found.has(on.page) &&
				(project === undefined || on.project === project)
			)
				found.set(on.page, { ...on, best: passageOf(hit.text, words) });
		}
		return [...found.values()].slice(0, PAGES_SHOWN);
	}

	const wordsOf = (
		{ q, also }: Pick<MemorySearchRequest, "q" | "also">,
		meaning: boolean,
	) => [
		...new Set(
			[q, also].flatMap((text) => (text ? wordsForSearch(text, meaning) : [])),
		),
	];

	/** The facts, chats, notes and pages that match, for the owner. `words`: what to mark in a passage. */
	async function extraHits(
		docs: SearchDocs,
		request: MemorySearchRequest,
		words: string[],
		scope: () => SearchScope,
	): Promise<
		Pick<
			MemoryAppSearchReply,
			| "facts"
			| "chats"
			| "factsTotal"
			| "chatsTotal"
			| "notes"
			| "summaries"
			| "notesTotal"
			| "pages"
		>
	> {
		const { q, also, project, device, since, until, kind } = request;
		if (
			kind !== undefined &&
			kind !== "fact" &&
			kind !== "chat" &&
			kind !== "note"
		)
			return {};
		// a page is of no computer, and is shown only where no kind is asked for
		const pages =
			kind === undefined && device === undefined
				? (await pageHits(docs, request, words)).map(
						({ project: _, ...page }) => page,
					)
				: [];
		const ask = async (of: string) =>
			(
				await client.call({
					op: "search",
					q,
					also,
					filter: { projects: [of], since, until },
				})
			).hits ?? [];

		const facts: Found[] = [];
		let factsTotal = 0;
		if (kind === undefined || kind === "fact") {
			const seen = new Set<string>();
			for (const hit of await ask(FACT_DOCS)) {
				if (seen.has(hit.session)) continue;
				seen.add(hit.session);
				const fact = docs.fact(docId(hit.session));
				if (
					fact &&
					fact.state !== "wrong" &&
					(project === undefined || fact.project === project) &&
					(device === undefined || factDevice(fact) === device)
				) {
					factsTotal += 1;
					if (facts.length < FACTS_SHOWN)
						facts.push({
							...fact,
							// the index also gives what is only near: the screen keeps that apart
							...(passageOf(fact.text, words).marks.length === 0 && {
								nearest: true as const,
							}),
						});
				}
			}
		}

		// a chat is of no project and of no computer
		const chats = new Map<string, Passage[]>();
		const chatsAsked = kind === undefined || kind === "chat";
		if (chatsAsked && project === undefined && device === undefined)
			for (const hit of await ask(CHAT_DOCS)) {
				const passages = chats.get(hit.session) ?? [];
				const passage = passageOf(hit.text, words);
				if (
					passages.length > CHATS_SHOWN ||
					passages.some((p) => p.text === passage.text)
				)
					continue;
				passages.push({
					address: formatAddress(hit.session, hit.number),
					kind: hit.kind as MemoryKind,
					...passage,
				});
				chats.set(hit.session, passages);
			}
		const found = [...chats].flatMap(([session, [best, ...more]]) => {
			const id = docId(session);
			const chat = docs.chat(id);
			return chat && best
				? [{ chat: id, ...chat, best, more: more.slice(0, 20) }]
				: [];
		});
		const written =
			kind === undefined || kind === "note"
				? await notesFound(docs, request, scope)
				: [];
		return {
			facts,
			factsTotal,
			chats: found.slice(0, CHATS_SHOWN),
			chatsTotal: found.length,
			notes: written
				.flatMap((n) => (n.type === "note" ? [n.note] : []))
				.slice(0, NOTES_SHOWN),
			summaries: written
				.flatMap((n) => (n.type === "summary" ? [n.summary] : []))
				.slice(0, NOTES_SHOWN),
			notesTotal: written.length,
			...(pages.length > 0 && { pages }),
		};
	}

	/** The hits that may be shown now, each with its session as the database has it, one for each row. */
	function allowed(
		hits: Hit[],
		scope: SearchScope,
		device: string | undefined,
	) {
		const ids = [...new Set(hits.map((hit) => hit.session))];
		const sessions = new Map(
			db
				.select({
					id: memorySession.id,
					projectId: memorySession.projectId,
					deviceId: memorySession.deviceId,
					externalId: memorySession.externalId,
					title: memorySession.title,
					rows: memorySession.rows,
					lastAt: memorySession.lastAt,
				})
				.from(memorySession)
				.where(inArray(memorySession.id, ids))
				.all()
				.map((s) => [s.id, s]),
		);
		const going = deps.going();
		const rows = new Set<string>();
		return hits.flatMap((hit) => {
			const session = sessions.get(hit.session);
			const row = JSON.stringify([hit.session, hit.number]);
			if (
				!session ||
				going.has(session.id) ||
				hit.number > session.rows ||
				!showsFrom(scope, session.projectId, session.deviceId) ||
				(device !== undefined && session.deviceId !== device) ||
				rows.has(row)
			)
				return [];
			rows.add(row);
			return [{ hit, session }];
		});
	}

	const readable = () => {
		if (deps.ready && !deps.ready())
			throw new IndexDown(client.down() ? "unreachable" : "starting");
	};

	return {
		async pages(request) {
			readable();
			return deps.docs
				? pageHits(deps.docs, request, wordsOf(request, false))
				: [];
		},

		async search(request, scope) {
			readable();
			const offset = offsetOf(request.cursor);
			const { q, also, project, device, since, until } = request;
			const only =
				request.kind === "fact" ||
				request.kind === "chat" ||
				request.kind === "note";
			const kind = only ? undefined : (request.kind as MemoryKind | undefined);
			const empty = { conversations: [], rebuilding: deps.rebuilding() };
			const asked = scope();
			const owner = asked.projects === null;
			const before = narrowed(asked, project);
			if (before.projects?.length === 0) return empty;
			// what only its own sender sees is asked for apart, so that the others' matches do not crowd it out
			const own = before.own;
			const mine = before.projects?.filter((id) => own?.projects.includes(id));
			const open = only
				? []
				: before.projects === null
					? deps.docs
						? conversationProjects()
						: null
					: before.projects.filter((id) => !mine?.includes(id));
			const ask = (projects: string[] | null, of: string | undefined) =>
				client.call({
					op: "search",
					q,
					also,
					filter: { projects, device: of, since, until, kind },
				});
			const replies = [];
			if (open === null || open.length > 0)
				replies.push(await ask(open, device));
			if (
				!only &&
				own &&
				mine?.length &&
				(device === undefined || device === own.device)
			)
				replies.push(await ask(mine, own.device));
			const reply = {
				hits: interleave(replies.map((r) => r.hits ?? [])),
				meaning:
					replies.find((r) => r.meaning && r.meaning !== "on")?.meaning ??
					replies[0]?.meaning,
			};
			// again, as things are at the moment of the answer
			const found = allowed(reply.hits, narrowed(scope(), project), device);
			const meaning = reply.meaning === "on" ? undefined : reply.meaning;
			const words = wordsOf(request, reply.meaning === "on");
			const extra =
				owner && deps.docs && offset === 0
					? await extraHits(deps.docs, request, words, scope)
					: {};

			// a session resumed on a second computer is one conversation
			const conversations = new Map<string, typeof found>();
			for (const entry of found) {
				const key = JSON.stringify([
					entry.session.projectId,
					entry.session.externalId,
				]);
				const list = conversations.get(key);
				if (list) list.push(entry);
				else conversations.set(key, [entry]);
			}
			const page = [...conversations.values()].slice(offset, offset + PAGE);
			return {
				...empty,
				...extra,
				total: conversations.size,
				conversations: page.map((entries) => {
					const texts = new Set<string>();
					const passages: Passage[] = [];
					for (const { hit } of entries) {
						const passage = passageOf(hit.text, words);
						if (texts.has(passage.text)) continue;
						texts.add(passage.text);
						passages.push({
							address: formatAddress(hit.session, hit.number),
							kind: hit.kind as MemoryKind,
							...passage,
						});
						if (passages.length > MORE) break;
					}
					const [{ session }] = entries as [(typeof found)[number]];
					const [best, ...more] = passages as [Passage, ...Passage[]];
					return {
						session: session.id,
						title: session.title,
						project: session.projectId,
						device: session.deviceId,
						at: session.lastAt,
						best,
						more,
					};
				}),
				...(conversations.size > offset + PAGE
					? { cursor: `o${offset + PAGE}` }
					: {}),
				...(meaning ? { meaning } : {}),
			};
		},
		async notes(request, scope) {
			if (deps.ready && !deps.ready())
				throw new IndexDown(client.down() ? "unreachable" : "starting");
			return deps.docs ? notesFound(deps.docs, request, scope) : [];
		},
		async warm() {
			await client.call({ op: "wake" }).catch(() => {});
		},
	};
}
