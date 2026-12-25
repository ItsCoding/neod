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

// What the owner's screens read of a page: the paragraphs that are true now, the facts behind them, the pages it links
// with and how its paragraphs were worded before. Everything here is text for the owner's browser only.

export interface PageViews {
	view(page: string): MemoryPageView | null;
	/** The page a note shows; null: the note is none. */
	ofNote(note: string): MemoryPageView | null;
	/** The wordings of the paragraphs that are on the page, the newest first. */
	history(page: string): MemoryPageChange[];
}

export function createPageViews(deps: {
	section: Pick<Section, "read">;
	pages: Pick<Pages, "page" | "rows" | "paragraphs" | "history">;
	facts: Pick<Facts, "get">;
	store: Pick<NotesStore, "get">;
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
		const outgoing = new Set(page.paragraphs.flatMap((p) => p.links));
		const incoming = pages
			.paragraphs({})
			.filter((p) => p.links.includes(id) && !outgoing.has(p.page))
			.map((p) => p.page);
		const cited = new Set([
			...page.paragraphs.flatMap((p) => p.facts),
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

		ofNote(note) {
			const row = pages.rows().find((r) => r.noteId === note);
			return row ? view(row.id) : null;
		},

		history(page) {
			return pages
				.paragraphs({ page })
				.flatMap((paragraph) =>
					pages.history(paragraph.id).map((wording, i, all) => ({
						paragraph: paragraph.id,
						n: wording.n,
						at: wording.at,
						writtenBy: wording.writtenBy,
						level: wording.level,
						text: wording.text,
						before: all[i + 1]?.text ?? null,
						current: i === 0,
					})),
				)
				.sort((a, b) => b.at - a.at || b.n - a.n);
		},
	};
}
