import { eq, ne } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { assistantChat, assistantMessage, memoryFact } from "../db/schema.js";
import { chatRows } from "./draw/chats.js";
import type { Facts } from "./facts/store.js";
import type { IndexDocs } from "./index/indexer.js";
import type { Pages } from "./pages/store.js";

// The facts and Assistant chats as the search index takes them: each is one session of its own. All facts stand in one
// project of the index and all chats in another; no computer's search holds either, and a conversation's search asks for
// the projects of conversations only.

export const FACT_DOCS = "_facts";
export const CHAT_DOCS = "_assistant";
/** The paragraphs neod wrote on pages, one session each. Only the owner's searches ask for them. */
export const PAGE_DOCS = "_pages";
export const factDoc = (id: string) => `fact_${id}`;
export const chatDoc = (id: string) => `chat_${id}`;
export const pageDoc = (id: string) => `page_${id}`;
/** The id of the fact or chat a session of the index stands for. */
export const docId = (session: string) =>
	session.slice(session.indexOf("_") + 1);

const seconds = (at: number) => Math.floor(at / 1000) + 1;

export function createIndexDocs(deps: {
	db: Db;
	facts: Pick<Facts, "get">;
	/** neod's paragraphs that are true now; absent while Notes is off. */
	pages?: Pick<Pages, "paragraphs" | "paragraph">;
}): IndexDocs {
	const { db, facts, pages } = deps;
	return {
		list() {
			// a fact marked wrong is not searched
			const held = db
				.select({ id: memoryFact.id, at: memoryFact.updatedAt })
				.from(memoryFact)
				.where(ne(memoryFact.state, "wrong"))
				.all();
			const chats = db
				.select({ id: assistantChat.id, at: assistantChat.updatedAt })
				.from(assistantChat)
				.all();
			// an answer still being written: taken once it is whole
			const writing = new Set(
				db
					.select({ chat: assistantMessage.chatId })
					.from(assistantMessage)
					.where(eq(assistantMessage.status, "streaming"))
					.all()
					.map((m) => m.chat),
			);
			return [
				...held.map((f) => ({
					session: factDoc(f.id),
					project: FACT_DOCS,
					version: seconds(f.at),
				})),
				...chats
					.filter((c) => !writing.has(c.id))
					.map((c) => ({
						session: chatDoc(c.id),
						project: CHAT_DOCS,
						version: seconds(c.at),
					})),
				...(pages?.paragraphs({}) ?? []).map((p) => ({
					session: pageDoc(p.id),
					project: PAGE_DOCS,
					version: seconds(p.changedAt),
				})),
			];
		},
		read(session) {
			const id = docId(session);
			if (session.startsWith("chat_")) return chatRows(db, id, 0);
			if (session.startsWith("page_")) {
				const paragraph = pages?.paragraph(id);
				return paragraph
					? [
							{
								number: 1,
								uuid: paragraph.id,
								at: paragraph.changedAt,
								kind: "page",
								text: paragraph.text,
							},
						]
					: [];
			}
			const fact = facts.get(id)?.fact;
			return fact
				? [
						{
							number: 1,
							uuid: fact.id,
							at: fact.happenedAt,
							kind: "fact",
							text: fact.text,
						},
					]
				: [];
		},
	};
}
