import {
	dayIn,
	MEMORY_PAGE_TITLE_MAX,
	MEMORY_PARAGRAPHS_PER_ANSWER,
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
import { apartUnknown } from "../apart-list.js";
import { heldBack } from "../facts/permission.js";
import { type Facts, factDevice } from "../facts/store.js";
import { answersFor, saidByComputer } from "../installation.js";
import {
	factLine,
	outgoing,
	pageLine,
	paragraphLine,
	removedLine,
} from "./prompt.js";
import type {
	PageParagraph,
	PageRow,
	Pages,
	UnshownParagraph,
} from "./store.js";

// What a request to write a project's pages holds: its new facts, its own paragraphs with the facts behind them, the titles
// of the pages it may write on and the owner's rules. Facts only, never a conversation, and nothing of another project but
// the titles of topic pages, and those only while that project's facts may be sent. A fact that is wrong, deleted, held
// back from a model or of a computer that no longer says yes to it is never in it, nor a paragraph that rests on one, and
// every text passes the secret filter once more on its way out.

export const PAGE_FACTS_MAX = 150;
export const PAGE_CHARS_MAX = 60_000;
/** Of the hidden paragraphs, how many one request offers the facts of: about half of what an answer may hold. */
export const PAGE_HIDDEN_MAX = MEMORY_PARAGRAPHS_PER_ANSWER / 2;
/** After so many answers that did not write them, the facts of a hidden paragraph rest until something about them changes. */
export const PAGE_HIDDEN_TRIES = 3;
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
	/** `page`: the `n` of one of `pages`. `version`: not sent, but compared when the answer is applied. */
	paragraphs: {
		n: number;
		id: string;
		page: number;
		text: string;
		version: number;
	}[];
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
	/**
	 * Not sent: hidden paragraphs whose facts are in `facts` again, `mark` a hash of those. One goes once its facts stand on a
	 * page again.
	 */
	forget: { id: string; mark: string }[];
	/** Not sent: dropped paragraphs whose facts are in `facts` again, so that they are offered once. */
	again: string[];
}

/**
 * Whether a project's facts may be sent for pages: it is there and not blocked, and where computers were asked about it, one
 * of them said yes or only facts and has not said No since over another connection. In doubt, no.
 */
export function mayWrite(db: Db, project: string): boolean {
	const found = db
		.select({ blocked: memoryProject.blocked })
		.from(memoryProject)
		.where(eq(memoryProject.id, project))
		.get();
	if (found?.blocked !== false) return false;
	const rows = db
		.select({ answer: memoryAnswer.answer, device: memoryAnswer.deviceId })
		.from(memoryAnswer)
		.where(eq(memoryAnswer.projectId, project))
		.all();
	return (
		rows.length === 0 ||
		rows.some(
			({ answer, device }) =>
				(answer === "yes" || answer === "facts") &&
				saidByComputer(db, project, device) !== "nothing",
		)
	);
}

/**
 * Whether what a computer gave about a project may still be sent: it answers yes or only facts for it, and no for no folder
 * of it, as drawing does, over every connection it had. A computer with no answer left is a no.
 */
export function mayWriteFrom(db: Db, project: string, device: string): boolean {
	const answers = answersFor(db, project, device);
	return (
		(answers.includes("yes") || answers.includes("facts")) &&
		saidByComputer(db, project, device) !== "nothing"
	);
}

/** "Keep to itself": nothing of the project goes into another project's request. */
export const isApart = (db: Db, project: string): boolean =>
	apartUnknown(db) ||
	db
		.select({ apart: memoryProject.apart })
		.from(memoryProject)
		.where(eq(memoryProject.id, project))
		.get()?.apart === true;

export interface CollectDeps {
	/** `mayWrite`, and no deletion of the project noted. */
	allowed(project: string): boolean;
	/** `isApart`. */
	apart(project: string): boolean;
	/** `mayWriteFrom`. */
	allowedFrom(project: string, device: string): boolean;
	facts: Pick<Facts, "get" | "changed">;
	pages: Pick<
		Pages,
		"own" | "page" | "rows" | "paragraphs" | "unshown" | "takenOff"
	>;
	/** The note of a page; null: it is in the trash or deleted, and not written. */
	note(noteId: string): { title: string } | null;
	/** The owner's "Rules for writing", as text. */
	rules(): string;
	/** The time zone of the owner's page: a fact's day is named in it. */
	zone?: string;
	/** A change stamped later than this is not read yet: its place would hide what comes before it. */
	now?: number;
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

	const alone = deps.apart(project);
	const topics = deps.pages.rows().flatMap((page) => {
		if (page.kind !== "topic") return [];
		const maker = page.madeBy;
		// a project kept to itself writes on pages of its own alone, and nobody else on a page it made: an answer that was
		// sent such a page is thrown away, so sending one would be paid for every night
		if (maker !== project && (alone || (maker !== null && deps.apart(maker))))
			return [];
		// a title can say what a project is about: it goes only while the project whose run made the page may be sent
		const told = maker !== null && deps.allowed(maker);
		if (!told && !written.has(page.id)) return [];
		const note = deps.note(page.noteId);
		return note ? [{ page, title: note.title, told }] : [];
	});
	// those this project writes on, then the newest
	const kept = new Set(
		[
			...topics.filter((t) => written.has(t.page.id)),
			...topics.filter((t) => !written.has(t.page.id)).reverse(),
		].slice(0, TOPICS_MAX),
	);
	const named = (page: PageRow, title: string, told: boolean) => {
		// a title the owner changed is theirs
		const ours = page.titleHash === memoryTextHash(title);
		// "Untitled topic" tells nothing, whoever made the page: whoever writes on it may name it
		if (ours && title === MEMORY_UNTITLED_TOPIC)
			return { title: null, renamable: written.has(page.id) };
		if (!told) return { title: null, renamable: false };
		return {
			title: titled(title),
			renamable: ours && page.madeBy === project,
		};
	};
	topics
		.filter((t) => kept.has(t))
		.forEach(({ page, title, told }, i) => {
			listed.push({ n: i + 1, id: page.id, ...named(page, title, told) });
		});
	return listed;
}

/** Null: nothing new. `ownerTook`: paragraphs the documents show as taken over or removed by the owner. */
export function collectWrite(
	deps: CollectDeps,
	project: string,
	cursor: Cursor | null,
	ownerTook: string[],
): { input: WriteInput; next: Cursor | null } | null {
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
	const known = new Map<string, MemoryFact | undefined>();
	const factOf = (id: string) => {
		if (!known.has(id)) known.set(id, facts.get(id)?.fact);
		return known.get(id);
	};
	/** A fact of a computer stays home once that computer no longer says yes to the project. */
	const goes = (fact: MemoryFact) => {
		const device = factDevice(fact);
		return device === undefined || deps.allowedFrom(project, device);
	};
	const mayGo = (paragraph: Pick<PageParagraph, "facts">) =>
		paragraph.facts.every((id) => {
			const fact = factOf(id);
			return fact !== undefined && goes(fact);
		});

	const written = pages.paragraphs({ project });
	const unshown = pages.unshown(project);
	const writtenOn = [...written, ...unshown.filter((p) => !p.dropped)];
	const listed = listPages(
		deps,
		project,
		new Set(writtenOn.map((p) => p.page)),
	);
	const numberOf = new Map(listed.map((page) => [page.id, page.n]));
	const took = new Set(ownerTook);

	const removed: string[] = [];
	let removedSize = 0;
	// Also what is off the page for good, hidden or dropped by now. The newest removed first, should they not all fit: what
	// the notes show and nobody has noted yet, then what was noted, the last one first.
	const noted = pages.takenOff({ project }).reverse();
	const off = [
		...written.filter(
			(p) => took.has(p.id) && !noted.some((other) => other.id === p.id),
		),
		...noted,
	];
	for (const paragraph of off.filter(mayGo)) {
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
	/** Those of `ids` that are not chosen yet and may go. */
	const unchosen = (ids: string[]) =>
		ids
			.filter((id) => !chosen.has(id))
			.flatMap((id) => {
				const fact = factOf(id);
				return fact && goes(fact) ? [given(fact)] : [];
			});

	// the paragraphs and what they rest on: at most half, those out of date first
	const half = size + (PAGE_CHARS_MAX - size) / 2;
	const offered = written.filter(
		(p) => !took.has(p.id) && numberOf.has(p.page) && mayGo(p),
	);
	const included = new Set<PageParagraph>();
	const byNeed = [...offered].sort(
		(a, b) =>
			Number(b.outdated) - Number(a.outdated) || b.changedAt - a.changedAt,
	);
	for (const paragraph of byNeed) {
		const more = unchosen(paragraph.facts);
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

	// the facts of paragraphs that are not read any more, all of one or none
	let news = 0;
	/** What the facts of a paragraph that may go are now: a change of them, or of which may go, makes another. */
	const markOf = (ids: string[]) =>
		memoryTextHash(
			JSON.stringify(
				ids.flatMap((id) => {
					const fact = factOf(id);
					return fact && goes(fact) ? [[id, fact.level, fact.text]] : [];
				}),
			),
		);
	/** `most`: of those that bring facts, how many at most. */
	const offerAgain = (items: UnshownParagraph[], most: number) => {
		const offered: { id: string; mark: string; given: number }[] = [];
		let bringing = 0;
		for (const item of items) {
			const mark = markOf(item.facts);
			const may = item.facts.filter((id) => {
				const fact = factOf(id);
				return fact !== undefined && goes(fact);
			});
			// one whose facts all stay home is left, for the day they may go
			if (item.facts.length > 0) {
				if (may.length === 0 || bringing >= most) continue;
				if (item.missed >= PAGE_HIDDEN_TRIES && item.mark === mark) continue;
			}
			const more = unchosen(may);
			const cost = more.reduce((sum, fact) => sum + costOf(fact), 0);
			if (
				size + cost > PAGE_CHARS_MAX ||
				chosen.size + more.length > PAGE_FACTS_MAX
			)
				continue;
			size += cost;
			for (const fact of more) chosen.set(fact.id, fact);
			if (may.length > 0) bringing++;
			offered.push({ id: item.id, mark, given: may.length });
		}
		return offered;
	};
	/** Its page is in the trash: left as it is, so that taking the page back brings it back. */
	const away = (item: UnshownParagraph) =>
		!numberOf.has(item.page) && pages.page(item.page)?.goneAt === null;
	// what disappeared from a page is news by itself; what the owner took stays theirs, and is left alone
	const forget = offerAgain(
		unshown.filter((p) => !p.dropped && !took.has(p.id) && !away(p)),
		PAGE_HIDDEN_MAX,
	);
	for (const item of forget) news += item.given;

	// then what changed since the last night, oldest first, as far as it fits
	const cited = new Set([...included].flatMap((p) => p.facts));
	let place = cursor;
	for (let more = true; more; ) {
		const found = facts.changed(
			project,
			place && { at: place.at, id: place.fact },
			READ,
		);
		more = found.length === READ;
		for (const { id, fact, at } of found) {
			if (at > (deps.now ?? at)) {
				more = false;
				break;
			}
			const tells =
				fact !== null &&
				!heldBack(fact) &&
				goes(fact) &&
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
			place = { at, fact: id };
		}
	}
	if (news === 0) return null;
	// last, in what room is left: they start no run and hold back nothing new
	const again = offerAgain(
		unshown.filter((p) => p.dropped && !took.has(p.id) && !away(p)),
		Number.POSITIVE_INFINITY,
	);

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
					version: p.version,
				})),
			removed,
			pages: listed,
			rules,
			forget: forget.map(({ id, mark }) => ({ id, mark })),
			again: again.map((item) => item.id),
		},
		next: place,
	};
}
