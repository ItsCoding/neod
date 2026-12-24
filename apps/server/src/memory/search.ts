import {
	formatAddress,
	type MemorySearchReply,
	type MemorySearchRequest,
	NeoError,
	type Passage,
} from "@neo/shared";
import { eq, inArray } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { memoryProject, memorySession } from "../db/schema.js";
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
}

/** What a computer may search: what it sends and what it was given, and nothing that is closed to all computers. */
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
	return {
		projects: projects.visible(deviceId).filter((id) => !closed.has(id)),
	};
}

/** The scope narrowed to the project that is asked for. */
const narrowed = ({ projects }: SearchScope, one: string | undefined) => {
	if (one === undefined) return projects;
	return projects === null || projects.includes(one) ? [one] : [];
};

function offsetOf(cursor: string | undefined) {
	if (cursor === undefined) return 0;
	const match = /^o(\d{1,4})$/.exec(cursor);
	if (!match) throw new NeoError("INVALID", "Not a page of a search");
	return Number(match[1]);
}

export interface Search {
	/**
	 * `scope` is asked before the index and again for every result, so that what is closed or given up meanwhile is not
	 * shown. Throws `IndexDown`.
	 */
	search(
		request: MemorySearchRequest,
		scope: () => SearchScope,
	): Promise<MemorySearchReply>;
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
}): Search {
	const { db, client } = deps;

	/** The hits that may be shown now, each with its session as the database has it, one for each row. */
	function allowed(
		hits: Hit[],
		projects: string[] | null,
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
				(projects !== null && !projects.includes(session.projectId)) ||
				(device !== undefined && session.deviceId !== device) ||
				rows.has(row)
			)
				return [];
			rows.add(row);
			return [{ hit, session }];
		});
	}

	return {
		async search(request, scope) {
			if (deps.ready && !deps.ready())
				throw new IndexDown(client.down() ? "unreachable" : "starting");
			const offset = offsetOf(request.cursor);
			const { q, also, project, device, since, until, kind } = request;
			const empty = { conversations: [], rebuilding: deps.rebuilding() };
			const before = narrowed(scope(), project);
			if (before?.length === 0) return empty;
			const reply = await client.call({
				op: "search",
				q,
				also,
				filter: { projects: before, device, since, until, kind },
			});
			// again, as things are at the moment of the answer
			const found = allowed(
				reply.hits ?? [],
				narrowed(scope(), project),
				device,
			);
			const meaning = reply.meaning === "on" ? undefined : reply.meaning;
			const words = [
				...new Set(
					[q, also].flatMap((text) =>
						text ? wordsForSearch(text, reply.meaning === "on") : [],
					),
				),
			];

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
				conversations: page.map((entries) => {
					const texts = new Set<string>();
					const passages: Passage[] = [];
					for (const { hit } of entries) {
						const passage = passageOf(hit.text, words);
						if (texts.has(passage.text)) continue;
						texts.add(passage.text);
						passages.push({
							address: formatAddress(hit.session, hit.number),
							kind: hit.kind,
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
