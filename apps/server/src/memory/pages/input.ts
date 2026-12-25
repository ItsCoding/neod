import {
	dayIn,
	MEMORY_PAGE_TITLE_MAX,
	MEMORY_RULES_MAX,
	MEMORY_UNTITLED_TOPIC,
	type MemoryFact,
	type MemoryFactKind,
	type MemoryFactLevel,
	type MemoryFactState,
	memoryTextHash,
	removeSecrets,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { memoryAnswer, memoryProject } from "../../db/schema.js";
import { heldBack } from "../facts/permission.js";
import type { Facts } from "../facts/store.js";
import {
	factLine,
	outgoing,
	pageLine,
	paragraphLine,
	removedLine,
} from "./prompt.js";
import type { PageParagraph, PageRow, Pages } from "./store.js";

// What a request to write a project's pages holds: its new facts, its own paragraphs with the facts behind them, the titles
// of the pages it may write on and the owner's rules. Facts only, never a conversation, and nothing of another project but
// the titles of topic pages. A fact that is wrong, deleted or held back from a model is never in it, and every text passes
// the secret filter once more on its way out.

export const PAGE_FACTS_MAX = 150;
export const PAGE_CHARS_MAX = 60_000;
/** Of the topic pages, how many titles go along. */
const TOPICS_MAX = 100;
const REMOVED_CHARS = 6000;
/** Changed facts read at a time. */
const READ = 200;

/** How far a project was read: the last change taken. */
export interface Cursor {
	at: number;
	fact: string;
}

export interface WriteInput {
	facts: {
		n: number;
		id: string;
		kind: MemoryFactKind;
		level: MemoryFactLevel;
		state: MemoryFactState;
		text: string;
		date: string;
	}[];
	/** `page`: the `n` of one of `pages`. */
	paragraphs: { n: number; id: string; page: number; text: string }[];
	/** What the owner took out or made theirs. */
	removed: string[];
	/**
	 * The pages that may be written on. 0 is the project's own, `id` null while it is not made yet, and not listed at all where
	 * the owner put it away. `title` null: none.
	 */
	pages: {
		n: number;
		id: string | null;
		title: string | null;
		renamable: boolean;
	}[];
	rules: string;
}

/**
 * Whether a project's facts may be sent for pages: it is there and not blocked, and where computers were asked about it, one
 * of them said yes or only facts. In doubt, no.
 */
export function mayWrite(db: Db, project: string): boolean {
	const found = db
		.select({ blocked: memoryProject.blocked })
		.from(memoryProject)
		.where(eq(memoryProject.id, project))
		.get();
	if (found?.blocked !== false) return false;
	const answers = db
		.select({ answer: memoryAnswer.answer })
		.from(memoryAnswer)
		.where(eq(memoryAnswer.projectId, project))
		.all()
		.map((row) => row.answer);
	return (
		answers.length === 0 || answers.includes("yes") || answers.includes("facts")
	);
}

export interface CollectDeps {
	/** `mayWrite`, and no deletion of the project noted. */
	allowed(project: string): boolean;
	facts: Pick<Facts, "get" | "changed">;
	pages: Pick<Pages, "own" | "rows" | "paragraphs">;
	/** The note of a page; null: it is in the trash or deleted, and not written. */
	note(noteId: string): { title: string } | null;
	/** The owner's "Rules for writing", as text. */
	rules(): string;
	/** The time zone of the owner's page: a fact's day is named in it. */
	zone?: string;
}

const titled = (title: string) =>
	[...outgoing(title)].slice(0, MEMORY_PAGE_TITLE_MAX).join("") || null;

function listPages(
	deps: CollectDeps,
	project: string,
	written: Set<string>,
): WriteInput["pages"] {
	const listed: WriteInput["pages"] = [];
	const own = deps.pages.own(project);
	const ownNote = own && own.goneAt === null ? deps.note(own.noteId) : null;
	if (!own) listed.push({ n: 0, id: null, title: null, renamable: false });
	else if (ownNote)
		listed.push({
			n: 0,
			id: own.id,
			title: titled(ownNote.title),
			renamable: false,
		});

	const topics = deps.pages.rows().flatMap((page) => {
		if (page.kind !== "topic") return [];
		const note = deps.note(page.noteId);
		return note ? [{ page, title: note.title }] : [];
	});
	// those this project writes on, then the newest
	const kept = new Set(
		[
			...topics.filter((t) => written.has(t.page.id)),
			...topics.filter((t) => !written.has(t.page.id)).reverse(),
		].slice(0, TOPICS_MAX),
	);
	const named = (page: PageRow, title: string) => {
		// a title the owner changed is theirs
		const ours = page.titleHash === memoryTextHash(title);
		const untitled = ours && title === MEMORY_UNTITLED_TOPIC;
		return {
			title: untitled ? null : titled(title),
			renamable:
				ours && (untitled ? written.has(page.id) : page.madeBy === project),
		};
	};
	topics
		.filter((t) => kept.has(t))
		.forEach(({ page, title }, i) => {
			listed.push({ n: i + 1, id: page.id, ...named(page, title) });
		});
	return listed;
}

/** Null: nothing new. `ownerTook`: paragraphs the documents show as taken over or removed by the owner. */
export function collectWrite(
	deps: CollectDeps,
	project: string,
	cursor: Cursor | null,
	ownerTook: string[],
): { input: WriteInput; next: Cursor } | null {
	const { facts, pages } = deps;
	if (!deps.allowed(project)) return null;
	// the rules keep their lines: they are the owner's instruction, not inside the fence
	const rules = [
		...removeSecrets(
			deps.rules().replace(/\p{Default_Ignorable_Code_Point}/gu, ""),
		).text,
	]
		.slice(0, MEMORY_RULES_MAX)
		.join("");
	const written = pages.paragraphs({ project });
	const listed = listPages(deps, project, new Set(written.map((p) => p.page)));
	const numberOf = new Map(listed.map((page) => [page.id, page.n]));
	const took = new Set(ownerTook);

	const removed: string[] = [];
	let removedSize = 0;
	// the newest first, should they not all fit
	for (const paragraph of written.filter((p) => took.has(p.id)).reverse()) {
		const text = outgoing(paragraph.text);
		removedSize += removedLine(text).length + 1;
		if (removedSize > REMOVED_CHARS) break;
		removed.unshift(text);
	}

	let size =
		rules.length +
		listed.reduce((sum, page) => sum + pageLine(page).length + 1, 0) +
		removed.reduce((sum, text) => sum + removedLine(text).length + 1, 0);

	type Chosen = Omit<WriteInput["facts"][number], "n"> & { at: number };
	const chosen = new Map<string, Chosen>();
	const given = (fact: MemoryFact): Chosen => ({
		id: fact.id,
		kind: fact.kind,
		level: fact.level,
		state: fact.state,
		text: outgoing(fact.text),
		date: dayIn(fact.happenedAt, deps.zone ?? "UTC", 0),
		at: fact.happenedAt,
	});
	const costOf = (fact: Chosen) =>
		factLine({ ...fact, n: PAGE_FACTS_MAX }).length + 1;

	// the paragraphs and what they rest on: at most half, those out of date first
	const half = size + (PAGE_CHARS_MAX - size) / 2;
	const offered = written.filter(
		(p) => !took.has(p.id) && numberOf.has(p.page),
	);
	const included = new Set<PageParagraph>();
	const byNeed = [...offered].sort(
		(a, b) =>
			Number(b.outdated) - Number(a.outdated) || b.changedAt - a.changedAt,
	);
	for (const paragraph of byNeed) {
		const more = paragraph.facts
			.filter((id) => !chosen.has(id))
			.flatMap((id) => {
				const fact = facts.get(id)?.fact;
				return fact ? given(fact) : [];
			});
		const cost =
			paragraphLine({
				n: offered.length,
				page: TOPICS_MAX,
				text: paragraph.text,
			}).length +
			1 +
			more.reduce((sum, fact) => sum + costOf(fact), 0);
		if (size + cost > half || chosen.size + more.length > PAGE_FACTS_MAX / 2)
			continue;
		size += cost;
		for (const fact of more) chosen.set(fact.id, fact);
		included.add(paragraph);
	}

	// then what changed since the last night, oldest first, as far as it fits
	const cited = new Set([...included].flatMap((p) => p.facts));
	let place = cursor;
	let news = 0;
	for (let more = true; more; ) {
		const found = facts.changed(
			project,
			place && { at: place.at, id: place.fact },
			READ,
		);
		more = found.length === READ;
		for (const { fact, at } of found) {
			const tells =
				!heldBack(fact) &&
				(fact.state === "current" ||
					(fact.state === "replaced" && cited.has(fact.id)));
			if (tells) {
				if (!chosen.has(fact.id)) {
					const one = given(fact);
					const cost = costOf(one);
					if (size + cost > PAGE_CHARS_MAX || chosen.size >= PAGE_FACTS_MAX) {
						more = false;
						break;
					}
					size += cost;
					chosen.set(fact.id, one);
				}
				news++;
			}
			place = { at, fact: fact.id };
		}
	}
	if (news === 0 || !place) return null;

	return {
		input: {
			facts: [...chosen.values()]
				.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
				.map(({ at: _, ...fact }, i) => ({ n: i + 1, ...fact })),
			paragraphs: offered
				.filter((p) => included.has(p))
				.map((p, i) => ({
					n: i + 1,
					id: p.id,
					page: numberOf.get(p.page) as number,
					text: outgoing(p.text),
				})),
			removed,
			pages: listed,
			rules,
		},
		next: place,
	};
}
