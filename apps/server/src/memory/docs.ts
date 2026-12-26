import type { MemoryNote, MemoryRunningSummary } from "@neo/shared";
import { eq, ne } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { assistantChat, assistantMessage, memoryFact } from "../db/schema.js";
import { chatRows } from "./draw/chats.js";
import type { Facts } from "./facts/store.js";
import type { IndexDocs } from "./index/indexer.js";
import type { IndexRow } from "./index/protocol.js";
import type { Pages } from "./pages/store.js";
import type { RunningNotes } from "./running/store.js";

// The facts, Assistant chats, running notes, summaries and page paragraphs as the search index takes them: each is one session
// of its own. All facts stand in one project of the index, all chats in another and all paragraphs in a third; no computer's
// search holds any of them. The notes and summaries of a project stand in a project of the index beside its conversations,
// with the computer whose session it was, so that a search of them can be held to what that computer may see. A conversation's
// search asks for the projects of conversations only.

export const FACT_DOCS = "_facts";
export const CHAT_DOCS = "_assistant";
/** The paragraphs neod wrote on pages, one session each. Only the owner's searches ask for them. */
export const PAGE_DOCS = "_pages";
export const factDoc = (id: string) => `fact_${id}`;
export const chatDoc = (id: string) => `chat_${id}`;
export const noteDoc = (id: string) => `note_${id}`;
export const summaryDoc = (id: string) => `summary_${id}`;
export const pageDoc = (id: string) => `page_${id}`;
/** The project of the index that holds the notes and summaries of one project. */
export const notesDocs = (project: string) => `_notes-${project}`;
/** The id of the fact, chat, note, summary or paragraph a session of the index stands for. */
export const docId = (session: string) =>
	session.slice(session.indexOf("_") + 1);

const seconds = (at: number) => Math.floor(at / 1000) + 1;

/** A note as one text: its title, the developer's words where it has them, what it says and the files. */
export const noteText = (note: MemoryNote) =>
	[note.title, note.quote, note.text, note.files.join(" ")]
		.filter(Boolean)
		.join("\n");
export const summaryText = (summary: MemoryRunningSummary) =>
	[summary.asked, summary.done, summary.learned, summary.next]
		.filter(Boolean)
		.join("\n");

export function createIndexDocs(deps: {
	db: Db;
	facts: Pick<Facts, "get">;
	running: Pick<RunningNotes, "refs" | "get" | "summary">;
	/** neod's paragraphs that are true now; absent while Notes is off. */
	pages?: Pick<Pages, "paragraphs" | "paragraph">;
}): IndexDocs {
	const { db, facts, running, pages } = deps;
	const one = (
		id: string,
		kind: IndexRow["kind"],
		at: number,
		text: string,
	): IndexRow[] => [{ number: 1, uuid: id, at, kind, text }];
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
			const { notes, summaries } = running.refs();
			const written =
				(doc: (id: string) => string) => (ref: (typeof notes)[number]) => ({
					session: doc(ref.id),
					project: notesDocs(ref.projectId),
					device: ref.deviceId,
					version: seconds(ref.writtenAt),
				});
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
				...notes.map(written(noteDoc)),
				...summaries.map(written(summaryDoc)),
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
					? one(paragraph.id, "page", paragraph.changedAt, paragraph.text)
					: [];
			}
			if (session.startsWith("note_")) {
				const note = running.get(id);
				return note ? one(note.id, "note", note.at, noteText(note)) : [];
			}
			if (session.startsWith("summary_")) {
				const found = running.summary(id);
				return found
					? one(found.id, "summary", found.at, summaryText(found))
					: [];
			}
			const fact = facts.get(id)?.fact;
			return fact
				? one(fact.id, "fact" as const, fact.happenedAt, fact.text)
				: [];
		},
	};
}
