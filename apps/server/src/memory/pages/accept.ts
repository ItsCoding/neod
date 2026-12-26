import {
	MEMORY_NEW_PAGES_PER_ANSWER,
	MEMORY_PAGE_TITLE_MAX,
	MEMORY_PARAGRAPH_LINKS,
	MEMORY_PARAGRAPH_MAX,
	MEMORY_PARAGRAPHS_PER_ANSWER,
	MEMORY_RULES_TITLE,
	MEMORY_UNTITLED_TOPIC,
	memoryTextHash,
	paragraphLevel,
	weakestLevel,
} from "@neo/shared";
import type { WriteInput } from "./input.js";
import { outgoing } from "./prompt.js";
import type { PageChange, PageTarget } from "./store.js";

// What is taken from an answer. A model decides nothing here but wording: it names facts, paragraphs and pages by the
// numbers of its own request, so it cannot reach anything that was not in it. The label, the sources that count, the
// limits, the links and which page may be renamed are decided here, and secrets are removed again.

/** What of a request is needed to read its answer; kept with a run, to read it after a restart. */
export interface WriteSent {
	facts: Pick<WriteInput["facts"][number], "n" | "id" | "level" | "state">[];
	paragraphs: Pick<
		WriteInput["paragraphs"][number],
		"n" | "id" | "page" | "version"
	>[];
	removed: string[];
	pages: WriteInput["pages"];
	forget: WriteInput["forget"];
	again: string[];
}

const FACTS_PER_PARAGRAPH = 20;
const FOUND_MAX = 20;

const record = (value: unknown): Record<string, unknown> =>
	typeof value === "object" && value !== null
		? (value as Record<string, unknown>)
		: {};
const items = (value: unknown): Record<string, unknown>[] =>
	Array.isArray(value) ? value.map(record) : [];
const numbers = (value: unknown): number[] =>
	Array.isArray(value)
		? [...new Set(value.filter((n): n is number => Number.isInteger(n)))]
		: [];

/** One line without a secret, at most `max` characters; "" where there is none. */
function clean(value: unknown, max: number): string {
	if (typeof value !== "string") return "";
	return [...outgoing(value)].slice(0, max).join("").trim();
}
const same = (text: string) => memoryTextHash(text.toLowerCase());

export function acceptWrite(
	input: WriteSent,
	answer: unknown,
	project: string,
): PageChange[] {
	const { paragraphs, drop, titles } = record(answer);
	const facts = new Map(
		input.facts.filter((f) => f.state === "current").map((f) => [f.n, f]),
	);
	const written = new Map(input.paragraphs.map((p) => [p.n, p]));
	const pages = new Map(input.pages.map((p) => [p.n, p]));
	const byTitle = new Map(
		input.pages.flatMap((p) => (p.title ? [[same(p.title), p] as const] : [])),
	);
	// names no new or renamed page gets: they mean something else
	const reserved = new Set(
		[MEMORY_RULES_TITLE, MEMORY_UNTITLED_TOPIC].map(same),
	);
	const removed = new Set(input.removed.map(same));
	const newPages = new Map<string, string>();
	const rewritten = new Set<string>();
	const changes: PageChange[] = [];

	/** Where a new paragraph goes; undefined: nowhere it may. */
	function target(
		page: unknown,
		newPage: unknown,
	): { to: PageTarget; n: number | null } | undefined {
		const title = clean(newPage, MEMORY_PAGE_TITLE_MAX);
		let at = typeof page === "number" ? pages.get(page) : undefined;
		if (page === null || page === undefined) {
			const known = title ? byTitle.get(same(title)) : undefined;
			if (title && !known) {
				if (reserved.has(same(title))) return undefined;
				const have = newPages.get(same(title));
				if (have === undefined) {
					if (newPages.size >= MEMORY_NEW_PAGES_PER_ANSWER) return undefined;
					newPages.set(same(title), title);
				}
				return { to: { newPage: have ?? title }, n: null };
			}
			// neither a page nor a title: the project's own
			at = known ?? (newPage === null ? pages.get(0) : undefined);
		}
		return at && { to: at.id, n: at.n };
	}

	let taken = 0;
	for (const item of items(paragraphs)) {
		if (taken >= MEMORY_PARAGRAPHS_PER_ANSWER) break;
		const text = clean(item.text, MEMORY_PARAGRAPH_MAX);
		const sources = numbers(item.sources)
			.flatMap((n) => facts.get(n) ?? [])
			.slice(0, FACTS_PER_PARAGRAPH);
		if (!text || sources.length === 0 || removed.has(same(text))) continue;

		let old: WriteSent["paragraphs"][number] | undefined;
		let at: { to: PageTarget; n: number | null } | undefined;
		if (item.replaces !== null && item.replaces !== undefined) {
			old = written.get(item.replaces as number);
			if (!old || rewritten.has(old.id)) continue;
		} else {
			at = target(item.page, item.newPage);
			if (!at) continue;
		}
		const own = old ? old.page : at?.n;
		const rest = {
			text,
			links: numbers(item.links)
				.filter((n) => n !== own)
				.flatMap((n) => pages.get(n)?.id ?? [])
				.slice(0, MEMORY_PARAGRAPH_LINKS),
			facts: sources.map((f) => f.id),
			level: paragraphLevel(weakestLevel(sources.map((f) => f.level))),
		};
		if (old) {
			rewritten.add(old.id);
			changes.push({
				type: "rewrite",
				paragraph: old.id,
				version: old.version,
				...rest,
			});
		} else if (at) changes.push({ type: "add", page: at.to, project, ...rest });
		taken++;
	}

	for (const n of numbers(drop)) {
		const paragraph = written.get(n);
		if (paragraph && !rewritten.has(paragraph.id))
			changes.push({
				type: "drop",
				paragraph: paragraph.id,
				version: paragraph.version,
			});
	}

	const renamed = new Set<number>();
	const titlesTaken = new Set([
		...byTitle.keys(),
		...newPages.keys(),
		...reserved,
	]);
	for (const item of items(titles)) {
		const page =
			typeof item.page === "number" ? pages.get(item.page) : undefined;
		if (!page?.renamable || page.n === 0 || !page.id || renamed.has(page.n))
			continue;
		const title = clean(item.title, MEMORY_PAGE_TITLE_MAX);
		// no title another page has or gets, and no change of nothing
		if (!title || titlesTaken.has(same(title))) continue;
		titlesTaken.add(same(title));
		renamed.add(page.n);
		changes.push({ type: "title", page: page.id, project, title });
	}

	// paragraphs that are not read and whose facts were in the request: looked at once it was answered, after what it writes
	if (Array.isArray(paragraphs)) {
		for (const { id, mark } of input.forget)
			changes.push({ type: "forget", paragraph: id, mark });
		for (const paragraph of input.again)
			changes.push({ type: "again", paragraph });
	}
	return changes;
}

/** Pairs of numbers that were sent, of `checkRequest`'s `sent`. Nothing else of an answer. */
export function acceptCheck(
	sent: { mine: number[]; facts: number[] },
	answer: unknown,
): { paragraph: number; fact: number }[] {
	const mine = new Set<unknown>(sent.mine);
	const facts = new Set<unknown>(sent.facts);
	const found = new Map<string, { paragraph: number; fact: number }>();
	for (const { paragraph, fact } of items(record(answer).found)) {
		if (mine.has(paragraph) && facts.has(fact))
			found.set(`${paragraph} ${fact}`, {
				paragraph: paragraph as number,
				fact: fact as number,
			});
	}
	return [...found.values()].slice(0, FOUND_MAX);
}
