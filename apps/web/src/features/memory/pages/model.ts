import {
	MEMORY_PARAGRAPH_ELEMENT,
	type MemoryFlag,
	type MemoryPageChange,
	type MemoryPageView,
	type MemoryParagraph,
	memoryTextHash,
} from "@neo/shared";

// What a written page shows and what becomes of its parts, with no React and no editor in it.

type Node = Record<string, unknown>;
const childrenOf = (node: Node): Node[] | null =>
	Array.isArray(node.children) ? (node.children as Node[]) : null;

/** neod's paragraphs the page shows: the server still holds the rows of what the owner took off. */
export function shownParagraphs(
	view: MemoryPageView,
): Map<string, MemoryParagraph> {
	const off = new Set(view.removed);
	return new Map(
		view.paragraphs.filter((p) => !off.has(p.id)).map((p) => [p.id, p]),
	);
}

/** The paragraphs a document refers to, in its order. */
export function refIds(nodes: readonly unknown[]): string[] {
	return nodes.flatMap((node) => {
		const element = node as Node;
		if (element.type === MEMORY_PARAGRAPH_ELEMENT)
			return [String(element.paragraph)];
		const children = childrenOf(element);
		return children ? refIds(children) : [];
	});
}

/** The facts behind what is shown, in the order the page names them: a source's number is its place here, from 1. */
export function sourceOrder(
	refs: readonly string[],
	shown: ReadonlyMap<string, MemoryParagraph>,
): string[] {
	return [...new Set(refs.flatMap((id) => shown.get(id)?.facts ?? []))];
}

type TextOf = (paragraph: string) => string | undefined;

/**
 * A reference that leaves its place (copied, pasted, duplicated) as the owner's own paragraph, which says what it came
 * from. The document holds no words, so without this the owner would get an empty line.
 */
function asOwn(node: Node, textOf: TextOf): Node[] {
	const id = String(node.paragraph);
	const text = textOf(id);
	return text ? [{ type: "p", from: id, children: [{ text }] }] : [];
}

function walk(
	nodes: readonly unknown[],
	replace: (node: Node) => Node[],
): Node[] {
	return (nodes as Node[]).flatMap((node) => {
		if (node.type === MEMORY_PARAGRAPH_ELEMENT) return replace(node);
		const children = childrenOf(node);
		if (!children) return [node];
		const next = walk(children, replace);
		return [{ ...node, children: next.length > 0 ? next : [{ text: "" }] }];
	});
}

/** Every reference becomes the owner's text. */
export const ownedNodes = (nodes: readonly unknown[], textOf: TextOf): Node[] =>
	walk(nodes, (node) => asOwn(node, textOf));

/** Only a second reference to a paragraph the document already has: one that is moved stays what it is. */
export const duplicatesOwned = (
	nodes: readonly unknown[],
	present: ReadonlySet<string>,
	textOf: TextOf,
): Node[] =>
	walk(nodes, (node) =>
		present.has(String(node.paragraph)) ? asOwn(node, textOf) : [node],
	);

/** The blocks whose words the night compares with the facts. */
export const TEXT_BLOCKS: ReadonlySet<string> = new Set([
	"p",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"blockquote",
]);

/** The disagreements found for a block that reads like this: an edited sentence has none. */
export function flagsOf(view: MemoryPageView, text: string): MemoryFlag[] {
	if (view.flags.length === 0) return [];
	const hash = memoryTextHash(text);
	return view.flags.filter((flag) => flag.textHash === hash);
}

export type HistoryAction = "delete" | "back" | "again" | null;

export interface HistoryRow extends MemoryPageChange {
	/** When what the row says happened. */
	when: number;
	who: "neod" | "Assistant" | "You";
	what: string;
	/** What the owner can do with this wording. */
	action: HistoryAction;
}

function whatOf(change: MemoryPageChange): string {
	const { gone } = change;
	if (gone?.by === "neod") return "neod took this out";
	if (gone)
		return gone.how === "taken"
			? "You made this paragraph yours"
			: "Removed by you";
	return change.before === null ? "New paragraph" : "Changed";
}

/** The page's history as rows, newest first. */
export function historyRows(
	changes: readonly MemoryPageChange[],
): HistoryRow[] {
	const newest = new Map<string, MemoryPageChange>();
	for (const change of changes) {
		const have = newest.get(change.paragraph);
		if (!have || change.n > have.n) newest.set(change.paragraph, change);
	}
	const actionOf = (change: MemoryPageChange): HistoryAction => {
		const last = newest.get(change.paragraph) as MemoryPageChange;
		// an older wording comes back only for a paragraph that is on the page
		if (change.n !== last.n) return last.gone ? null : "back";
		if (change.gone?.by === "neod") return "back";
		if (change.gone) return change.gone.how === "removed" ? "again" : null;
		return change.current ? "delete" : null;
	};
	return changes
		.map(
			(change): HistoryRow => ({
				...change,
				when: change.gone?.at ?? change.at,
				who:
					change.gone?.by === "you"
						? "You"
						: change.writtenBy === "assistant"
							? "Assistant"
							: "neod",
				what: whatOf(change),
				action: actionOf(change),
			}),
		)
		.sort((a, b) => b.when - a.when || b.n - a.n);
}
