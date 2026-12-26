// Which lines of a page "Turn into to-do list" takes, and what becomes of each item. Only read here; the flow that makes
// the database and replaces the lines is turn-into-todo.ts.
import {
	MEMORY_PARAGRAPH_ELEMENT,
	NOTES_DB_FROM_LIST_ITEMS,
	type NotesDbFromListInput,
} from "@neo/shared";
import { dayAsStored } from "./date-chip";

/** The parts of a block that are read here. */
export type ListBlock = {
	type?: string;
	id?: string;
	text?: string;
	children?: ListBlock[];
	indent?: number;
	listStyleType?: string;
	checked?: boolean;
	[more: string]: unknown;
};

export type CheckListItem = NotesDbFromListInput["items"][number];

export type CheckList = {
	/** The blocks `from` up to, not with, `to` are replaced. */
	from: number;
	to: number;
	items: CheckListItem[];
	title: string;
	/** How far the block that takes their place is indented: 0 unless the list is under another one. */
	indent: number;
};

const TITLE_MAX = 200;
const CONTENT_MAX = 1_000;

const isTodo = (block: ListBlock) => block.listStyleType === "todo";
const depth = (block: ListBlock) => block.indent ?? 0;

/**
 * The words of a line as they are stored in a title: a date as "15 Feb", whatever form it is shown in; a formula as its
 * source.
 */
const textOf = (node: ListBlock): string => {
	if (node.text !== undefined) return node.text;
	if (typeof node.value === "string") return node.value;
	const inside = (node.children ?? []).map(textOf).join("");
	return node.type === "date" ? dayAsStored(inside) : inside;
};

/** What no title may have (`PLAIN_TEXT`): the joiner of an emoji, a soft hyphen, direction marks, control characters. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** The words on one line, short enough for a title, never half a character. */
function titleOf(text: string): string {
	const line = text
		.replace(/\s+/g, " ")
		.replace(UNSEEN, "")
		.replace(/ {2,}/g, " ")
		.trim();
	if (line.length <= TITLE_MAX) return line;
	const cut = line.slice(0, TITLE_MAX);
	return (/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut).trim();
}

/** Whether the line itself holds more than a title can. */
function holdsMore(block: ListBlock): boolean {
	const {
		type,
		id,
		indent,
		listStyleType,
		checked,
		listStart,
		children,
		...more
	} = block;
	if (type !== "p" || Object.keys(more).length > 0) return true;
	if (
		(children ?? []).some(
			(child) => child.text === undefined || Object.keys(child).length > 1,
		)
	)
		return true;
	const text = textOf(block);
	return (
		text.includes("\n") ||
		text.trim().length > TITLE_MAX ||
		// left out of the title, so the page keeps them
		text.replace(/\s+/g, "").search(UNSEEN) >= 0
	);
}

/** The item's own line as a line of its page. */
function asLine(block: ListBlock): ListBlock {
	const { indent, listStyleType, listStart, listRestart, checked, ...line } =
		block;
	return line;
}

type Item = { head: number; end: number };

/** The check list that starts at `start`: its items, each with the lines under it. */
function listAt(blocks: readonly ListBlock[], start: number) {
	let base = depth(blocks[start] as ListBlock);
	const items: Item[] = [];
	let at = start;
	for (; at < blocks.length; at++) {
		const block = blocks[at] as ListBlock;
		// one of neod's paragraphs never goes into an entry, however far it is indented
		if (block.type === MEMORY_PARAGRAPH_ELEMENT) break;
		const last = items.at(-1);
		if (isTodo(block) && depth(block) <= base) base = depth(block);
		else if (depth(block) <= base) break;
		if (
			isTodo(block) &&
			(!last || depth(block) <= depth(blocks[last.head] as ListBlock))
		)
			items.push({ head: at, end: at + 1 });
		else if (last) last.end = at + 1;
	}
	return { start, end: at, base, items };
}

const holdsTodo = (block: ListBlock): boolean =>
	isTodo(block) || (block.children ?? []).some(holdsTodo);

/**
 * The check list that the lines `first` to `last` are about: all of it around one line, the items in it when more is
 * `selected`. Null when there is no check list there; `refused` says why one cannot be turned.
 */
export function collectCheckList(
	blocks: readonly ListBlock[],
	{
		first,
		last,
		selected,
		noteTitle,
	}: { first: number; last: number; selected: boolean; noteTitle: string },
): CheckList | { refused: string } | null {
	const touched = blocks.slice(first, last + 1);
	if (
		touched.some(
			(b) => (b.type === "table" || b.type === "column_group") && holdsTodo(b),
		)
	)
		return {
			refused:
				"A list in a table or in columns cannot be turned into a to-do list. Move it out first.",
		};
	const lists = [];
	for (let at = 0; at <= last && at < blocks.length; ) {
		if (!isTodo(blocks[at] as ListBlock)) {
			at++;
			continue;
		}
		const list = listAt(blocks, at);
		if (list.end > first) lists.push(list);
		at = list.end;
	}
	const [list, second] = lists;
	if (!list) return null;
	if (second)
		return { refused: "Only one list at a time: select lines of one list." };

	const chosen = selected
		? list.items.filter((item) => item.head <= last && item.end > first)
		: list.items;
	const head = chosen[0];
	const tail = chosen.at(-1);
	if (!head || !tail) return null;
	// what a taken-over paragraph came from holds on its page only: moved away, neod would read it as removed
	if (blocks.slice(head.head, tail.end).some((block) => "from" in block))
		return {
			refused:
				"A list with a paragraph you took over from neod stays on this page. It cannot be turned into a to-do list.",
		};

	const items: CheckListItem[] = [];
	for (const item of chosen) {
		const line = blocks[item.head] as ListBlock;
		const under = blocks.slice(item.head + 1, item.end);
		const title = titleOf(textOf(line));
		const more = under.length > 0 || holdsMore(line);
		if (!title && !more) continue;
		const content = more
			? [
					asLine(line),
					...under.map((block) => ({
						...block,
						indent: depth(block) - depth(line),
					})),
				]
			: undefined;
		if (content && content.length > CONTENT_MAX)
			return {
				refused: "One item has too many lines under it to become one entry.",
			};
		items.push({
			title: title || "Untitled",
			done: line.checked === true,
			...(content ? { content } : {}),
		});
	}
	if (items.length === 0)
		return { refused: "There is nothing in this list yet." };
	if (items.length > NOTES_DB_FROM_LIST_ITEMS)
		return {
			refused:
				"At most 1,000 items can be turned at once. Select fewer and do it in parts.",
		};

	const heading = blocks
		.slice(0, head.head)
		.reverse()
		.find((b) => /^h[1-6]$/.test(b.type ?? "") && textOf(b).trim() !== "");
	return {
		from: head.head,
		to: tail.end,
		items,
		title: titleOf(heading ? textOf(heading) : noteTitle) || "To-do list",
		indent: Math.max(0, list.base - 1),
	};
}
