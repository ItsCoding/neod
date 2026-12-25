import type {
	MemoryFact,
	MemoryPageChange,
	MemoryPageLink,
	MemoryPageView,
} from "@neo/shared";
import type { NotesStore } from "../../notes/store.js";
import type { Facts } from "../facts/store.js";
import type { Section } from "./section.js";
import type { Pages } from "./store.js";
import { ownerTook } from "./sync.js";

// What the owner's screens read of a page: the paragraphs that are true now, the facts behind them, the pages it links
// with and how its paragraphs were worded before. Everything here is text for the owner's browser only.

export interface PageViews {
	view(page: string): MemoryPageView | null;
	/**
	 * The page that shows a paragraph now; undefined: none does (not true any more, taken out or taken over by the owner,
	 * the note in the trash).
	 */
	found(
		paragraph: string,
	):
		| { page: string; noteId: string; title: string; project: string }
		| undefined;
	/** The page a note shows; null: the note is none. */
	ofNote(note: string): MemoryPageView | null;
	/**
	 * The wordings of the paragraphs that are on the page and of those that were taken off it, the newest first. The
	 * newest wording of one that is off says who took it (`gone`).
	 */
	history(page: string): MemoryPageChange[];
}

export function createPageViews(deps: {
	section: Pick<Section, "read" | "note" | "shown">;
	pages: Pages;
	facts: Pick<Facts, "get">;
	store: Pick<NotesStore, "get" | "loadDoc" | "tree">;
}): PageViews {
	const { section, pages, facts, store } = deps;

	function linkOf(id: string, incoming: boolean): MemoryPageLink | null {
		const row = pages.page(id);
		if (!row || row.goneAt !== null) return null;
		const node = store.get(row.noteId);
		if (!node || node.trashedAt !== null) return null;
		return { id, noteId: row.noteId, title: node.title, incoming };
	}

	function view(id: string): MemoryPageView | null {
		const page = section.read(id);
		if (!page) return null;
		// the screen knows from `removed` which paragraphs to leave out; what is drawn from them is left out here
		const held = section.shown({ page: id });
		const outgoing = new Set(held.flatMap((p) => p.links));
		const incoming = section
			.shown()
			.filter((p) => p.links.includes(id) && !outgoing.has(p.page))
			.map((p) => p.page);
		const cited = new Set([
			...held.flatMap((p) => p.facts),
			...page.flags.map((f) => f.fact),
		]);
		return {
			...page,
			sources: [...cited].flatMap((fact): MemoryFact[] => {
				const found = facts.get(fact)?.fact;
				return found && found.state !== "wrong" ? [found] : [];
			}),
			linked: [
				...[...outgoing].map((to) => linkOf(to, false)),
				...[...new Set(incoming)].map((from) => linkOf(from, true)),
			].filter((link) => link !== null && link.id !== id) as MemoryPageLink[],
		};
	}

	return {
		view,

		found(id) {
			const paragraph = pages.paragraph(id);
			const row = paragraph && pages.page(paragraph.page);
			const note = row && section.note(row.noteId);
			if (!paragraph || !row || !note) return undefined;
			if (ownerTook({ pages, store }, [row.id]).includes(id)) return undefined;
			return {
				page: row.id,
				noteId: row.noteId,
				title: note.title,
				project: paragraph.project,
			};
		},

		ofNote(note) {
			const row = pages.rows().find((r) => r.noteId === note);
			return row ? view(row.id) : null;
		},

		history(page) {
			ownerTook({ pages, store }, [page]);
			const off = new Map(pages.offPage(page).map((o) => [o.id, o]));
			const on = pages.paragraphs({ page }).map((p) => p.id);
			return [...new Set([...on, ...off.keys()])]
				.flatMap((id) =>
					pages.history(id).map((wording, i, all) => {
						const gone = off.get(id);
						return {
							paragraph: id,
							n: wording.n,
							at: wording.at,
							writtenBy: wording.writtenBy,
							level: wording.level,
							text: wording.text,
							before: all[i + 1]?.text ?? null,
							current: i === 0 && !gone,
							gone:
								i === 0 && gone
									? { by: gone.by, how: gone.how, at: gone.at }
									: null,
						};
					}),
				)
				.sort((a, b) => b.at - a.at || b.n - a.n);
		},
	};
}
