import {
	formatAddress,
	type MemoryAppSearchReply,
	type MemoryKind,
	type MemorySearchRequest,
	NeoError,
	type Passage,
} from "@neo/shared";
import { and, eq, inArray, ne } from "drizzle-orm";
import type { Db } from "../db/open.js";
import {
	memoryAnswer,
	memoryGrant,
	memoryProject,
	memorySession,
} from "../db/schema.js";
import { CHAT_DOCS, docId, FACT_DOCS, PAGE_DOCS } from "./docs.js";
import { factDevice } from "./facts/store.js";
import { type IndexClient, IndexDown } from "./index/client.js";
import { passageOf } from "./index/join.js";
import type { Hit } from "./index/store.js";
import { wordsForSearch } from "./index/words.js";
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
}

/** Whether the scope shows what `device` sent into `project`; no device: what no computer sent. */
export const showsFrom = (
	scope: SearchScope,
	project: string,
	device: string | undefined,
) =>
	(scope.projects === null || scope.projects.includes(project)) &&
	(!scope.own?.projects.includes(project) || device === scope.own.device);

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
	return answer !== undefined || session !== undefined;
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

/**
 * What a computer may search: what it sends and what it was given, and nothing that is closed to all computers. Of a
 * project that others are in and it was not given, it sees only what it sent: that it sends to it says nothing, since
 * anyone with a connected computer can claim a repository's address.
 */
export function deviceScope(
	db: Db,
	projects: Pick<Projects, "visible">,
	deviceId: string,
): SearchScope {
	const closed = new Set(
		db
			.select({ id: memoryProject.id })
			.from(memoryProject)
			.where(eq(memoryProject.blocked, true))
			.all()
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

/** The facts, chats and page paragraphs the index finds, as the database has them now. */
export interface SearchDocs {
	fact(id: string): Found | undefined;
	chat(id: string): { title: string; at: number } | undefined;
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

const FACTS_SHOWN = 10;
const CHATS_SHOWN = 20;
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

	/** The facts and chats that match, for the owner. `words`: what to mark in a passage. */
	async function extraHits(
		docs: SearchDocs,
		request: MemorySearchRequest,
		words: string[],
	): Promise<
		Pick<
			MemoryAppSearchReply,
			"facts" | "chats" | "factsTotal" | "chatsTotal" | "pages"
		>
	> {
		const { q, also, project, device, since, until, kind } = request;
		if (kind !== undefined && kind !== "fact" && kind !== "chat") return {};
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
		if (kind !== "chat") {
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
		if (kind !== "fact" && project === undefined && device === undefined)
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
		return {
			facts,
			factsTotal,
			chats: found.slice(0, CHATS_SHOWN),
			chatsTotal: found.length,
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
			const only = request.kind === "fact" || request.kind === "chat";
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
					? await extraHits(deps.docs, request, words)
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
		async warm() {
			await client.call({ op: "wake" }).catch(() => {});
		},
	};
}
