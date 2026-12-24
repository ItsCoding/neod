import { NOTES_INLINE_TYPES, NOTES_TEXT_TYPES } from "@neo/shared";
import { slateNodesToInsertDelta, yTextToSlateElement } from "@slate-yjs/core";
import * as Y from "yjs";
import type { NotesLive } from "./events.js";
import { blocksOf } from "./version-keeper.js";
import {
	canonicalContent,
	isBlankPage,
	type NoteVersions,
} from "./versions.js";

// A restore is one ordinary edit of the page: only the top-level blocks that differ are touched, and a block of text is
// changed in place, so what a device types meanwhile (also one that was offline for days) stays. Lost can be what is typed
// into a table, a code block, another block that holds blocks, or a block or link the version does not have. The page as it
// was is kept first; without that copy nothing happens.

/** Finding what two pages share is a table of one times the other; beyond this the differing middle is replaced whole. */
const MAX_PAIRS = 4_000_000;

/** The pairs [in a, in b] of the longest common sequence. */
function common(a: string[], b: string[]): [number, number][] {
	let head = 0;
	while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
	let tail = 0;
	while (
		tail < a.length - head &&
		tail < b.length - head &&
		a[a.length - 1 - tail] === b[b.length - 1 - tail]
	)
		tail += 1;
	const pairs: [number, number][] = [];
	for (let i = 0; i < head; i += 1) pairs.push([i, i]);
	const n = a.length - head - tail;
	const m = b.length - head - tail;
	if (n > 0 && m > 0 && n * m <= MAX_PAIRS) {
		const width = m + 1;
		const best = new Uint32Array((n + 1) * width);
		const at = (i: number, j: number) => best[i * width + j] as number;
		for (let i = n - 1; i >= 0; i -= 1)
			for (let j = m - 1; j >= 0; j -= 1)
				best[i * width + j] =
					a[head + i] === b[head + j]
						? at(i + 1, j + 1) + 1
						: Math.max(at(i + 1, j), at(i, j + 1));
		for (let i = 0, j = 0; i < n && j < m; ) {
			if (a[head + i] === b[head + j]) pairs.push([head + i++, head + j++]);
			else if (at(i + 1, j) >= at(i, j + 1)) i += 1;
			else j += 1;
		}
	}
	for (let i = tail; i > 0; i -= 1) pairs.push([a.length - i, b.length - i]);
	return pairs;
}

type Node = Record<string, unknown> & { text?: string; children?: Node[] };

/**
 * Whether an element holds text and inline elements only: a block that holds blocks has no text of its own. Yjs keeps no
 * empty text, so a paragraph that is only a link holds only the link.
 */
const textual = (node: Node): boolean =>
	Array.isArray(node.children) &&
	node.children.some(
		(child) =>
			typeof child.text === "string" ||
			child.neoInline === true ||
			NOTES_INLINE_TYPES.has(child.type as string),
	);

/** The type is an attribute like the others, so a text block can become another kind of text block in place. */
const patchable = (a: Node, b: Node): boolean =>
	(a.type === b.type ||
		(NOTES_TEXT_TYPES.has(a.type as string) &&
			NOTES_TEXT_TYPES.has(b.type as string))) &&
	textual(a) &&
	textual(b);

const plainText = (node: Node): string =>
	node.text ?? (node.children ?? []).map(plainText).join("");

/** How many characters two texts share at their start and end. */
function sharedEnds(a: string, b: string): number {
	const most = Math.min(a.length, b.length);
	let head = 0;
	while (head < most && a[head] === b[head]) head += 1;
	let tail = 0;
	while (
		tail < most - head &&
		a[a.length - 1 - tail] === b[b.length - 1 - tail]
	)
		tail += 1;
	return head + tail;
}

interface Words {
	text: string;
	counts: Map<string, number>;
	total: number;
}

function wordsOf(node: Node): Words {
	const text = plainText(node);
	const counts = new Map<string, number>();
	let total = 0;
	for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
		counts.set(word, (counts.get(word) ?? 0) + 1);
		total += 1;
	}
	return { text, counts, total };
}

/** Less alike than this, two blocks are not taken to be the same one for their words. */
const ALIKE = 0.2;

/** 0 to 1: the share of words both have, or of the start and end where that says more (one word, or no spaces). */
function likeness(a: Words, b: Words): number {
	const longer = Math.max(a.text.length, b.text.length);
	if (longer === 0) return 0;
	const [few, many] = a.counts.size <= b.counts.size ? [a, b] : [b, a];
	let both = 0;
	for (const [word, count] of few.counts)
		both += Math.min(count, many.counts.get(word) ?? 0);
	const words = a.total + b.total > 0 ? (2 * both) / (a.total + b.total) : 0;
	const found = Math.max(words, sharedEnds(a.text, b.text) / longer);
	return found < ALIKE ? 0 : found;
}

/** How many pairs of blocks of one stretch are compared; a longer stretch is only compared near its diagonal. */
const MAX_SCORED = 200_000;

/**
 * Which block of a stretch becomes which, keeping the order: as alike as possible in all, and where likeness does not
 * decide, by the place in the stretch. So every block that can be changed in place has a partner while there is one.
 */
function align(here: Node[], there: Node[]): [number, number][] {
	const n = here.length;
	const m = there.length;
	if (n === 0 || m === 0) return [];
	const reach =
		n * m <= MAX_SCORED
			? m
			: Math.max(Math.floor(MAX_SCORED / (2 * n)), Math.ceil(m / n) + 1, 8);
	const words = [here.map(wordsOf), there.map(wordsOf)] as const;
	const score = (i: number, j: number): number => {
		const a = here[i] as Node;
		const b = there[j] as Node;
		if (!patchable(a, b)) return 0;
		const like = likeness(words[0][i] as Words, words[1][j] as Words);
		return 1e6 * like + 1 - Math.abs(i / n - j / m) / 2;
	};
	const from = new Int32Array(n);
	const best: Float64Array[] = new Array(n);
	const own: Float64Array[] = new Array(n);
	/** The best for what is left of both; left of the compared band a block of `there` is skipped. */
	const rest = (i: number, j: number): number => {
		if (i >= n) return 0;
		const start = from[i] as number;
		return best[i]?.[Math.max(j, start) - start] ?? 0;
	};
	for (let i = n - 1; i >= 0; i -= 1) {
		const centre = n > 1 ? Math.round((i * (m - 1)) / (n - 1)) : 0;
		const start = Math.max(0, centre - reach);
		const end = Math.min(m - 1, centre + reach);
		from[i] = start;
		const row = new Float64Array(end - start + 1);
		const scores = new Float64Array(end - start + 1);
		best[i] = row;
		own[i] = scores;
		for (let j = end; j >= start; j -= 1) {
			const here1 = score(i, j);
			scores[j - start] = here1;
			row[j - start] = Math.max(
				here1 > 0 ? here1 + rest(i + 1, j + 1) : 0,
				rest(i + 1, j),
				j < end ? (row[j - start + 1] as number) : 0,
			);
		}
	}
	const pairs: [number, number][] = [];
	for (let i = 0, j = 0; i < n && j < m; ) {
		const start = from[i] as number;
		j = Math.max(j, start);
		const value = best[i]?.[j - start];
		if (value === undefined) {
			i += 1;
			continue;
		}
		const scored = own[i]?.[j - start] ?? 0;
		if (scored > 0 && value === scored + rest(i + 1, j + 1))
			pairs.push([i++, j++]);
		else if (value === rest(i + 1, j)) i += 1;
		else j += 1;
	}
	return pairs;
}

/**
 * The pairs of a differing stretch. Blocks with the same `id`, or else exactly the same words, are each other's (also in a
 * long stretch, where only their surroundings changed, such as the indent); what lies between is aligned.
 */
function pairUp(here: Node[], there: Node[]): [number, number][] {
	const anchor = (node: Node, alone: string): string => {
		if (!textual(node)) return alone;
		const kind = NOTES_TEXT_TYPES.has(node.type as string)
			? "text"
			: String(node.type);
		if (typeof node.id === "string") return `${kind} id ${node.id}`;
		const text = plainText(node);
		return text === "" ? alone : `${kind} words ${text}`;
	};
	const anchors = common(
		here.map((node, i) => anchor(node, `here ${i}`)),
		there.map((node, j) => anchor(node, `there ${j}`)),
	);
	anchors.push([here.length, there.length]);
	const pairs: [number, number][] = [];
	let i = 0;
	let j = 0;
	for (const [x, y] of anchors) {
		for (const [a, b] of align(here.slice(i, x), there.slice(j, y)))
			pairs.push([i + a, j + b]);
		if (x < here.length) pairs.push([x, y]);
		i = x + 1;
		j = y + 1;
	}
	return pairs;
}

/** One character, or one inline element, of what a block holds. */
interface Unit {
	/** Units with the same key can stay: an inline element of the same type is changed in place. */
	key: string;
	/** Its length in the Yjs type. */
	length: number;
	marks: Record<string, unknown>;
	node?: Node;
	type?: Y.XmlText;
}

const keyOf = (node: Node): string =>
	textual(node) ? `e${String(node.type)}` : `x${canonicalContent(node)}`;

function unitsOfType(element: Y.XmlText): Unit[] {
	const units: Unit[] = [];
	for (const op of element.toDelta() as {
		insert: unknown;
		attributes?: Record<string, unknown>;
	}[]) {
		const marks = op.attributes ?? {};
		if (typeof op.insert === "string")
			for (const char of op.insert)
				units.push({ key: `t${char}`, length: char.length, marks });
		else {
			const type = op.insert as Y.XmlText;
			const node = yTextToSlateElement(type) as unknown as Node;
			units.push({ key: keyOf(node), length: 1, marks, node, type });
		}
	}
	return units;
}

function unitsOfNodes(nodes: Node[]): Unit[] {
	const units: Unit[] = [];
	for (const node of nodes) {
		const { text, ...marks } = node;
		if (typeof text === "string")
			for (const char of text)
				units.push({ key: `t${char}`, length: char.length, marks });
		else units.push({ key: keyOf(node), length: 1, marks: {}, node });
	}
	return units;
}

/** The nodes units stand for: characters with the same marks are one text again. */
function nodesOf(units: Unit[]): Node[] {
	const nodes: Node[] = [];
	let marks = "";
	for (const unit of units) {
		if (unit.node) {
			nodes.push(unit.node);
			continue;
		}
		const own = canonicalContent(unit.marks);
		const last = nodes.at(-1);
		if (last?.text !== undefined && own === marks)
			last.text += unit.key.slice(1);
		else nodes.push({ ...unit.marks, text: unit.key.slice(1) });
		marks = own;
	}
	return nodes;
}

const insertOf = (nodes: Node[]) =>
	slateNodesToInsertDelta(nodes as never) as unknown[];

/** The formatting that turns `from` into `to`; null removes a mark. */
function marksChange(
	from: Record<string, unknown>,
	to: Record<string, unknown>,
): Record<string, unknown> | undefined {
	const change: Record<string, unknown> = {};
	for (const key of new Set([...Object.keys(from), ...Object.keys(to)])) {
		const a = from[key] ?? null;
		const b = to[key] ?? null;
		if (canonicalContent(a) !== canonicalContent(b)) change[key] = b;
	}
	return Object.keys(change).length > 0 ? change : undefined;
}

/**
 * Makes an element read as `node` without putting it in new: its attributes are set and removed, and of what it holds only
 * what differs between the common start and end is replaced, around the inline elements both have. So what a device types
 * into it meanwhile stays.
 */
function change(element: Y.XmlText, node: Node): void {
	const { children = [], ...wanted } = node;
	const current = element.getAttributes() as Record<string, unknown>;
	for (const [key, value] of Object.entries(wanted))
		if (
			current[key] === undefined ||
			canonicalContent(current[key]) !== canonicalContent(value)
		)
			element.setAttribute(key, value as string);
	for (const key of Object.keys(current))
		if (!(key in wanted)) element.removeAttribute(key);

	const here = unitsOfType(element);
	const there = unitsOfNodes(children);
	let head = 0;
	while (
		head < here.length &&
		head < there.length &&
		here[head]?.key === there[head]?.key
	)
		head += 1;
	let tail = 0;
	while (
		tail < here.length - head &&
		tail < there.length - head &&
		here[here.length - 1 - tail]?.key === there[there.length - 1 - tail]?.key
	)
		tail += 1;

	const ops: unknown[] = [];
	// Neighbours with the same formatting change are one `retain`: one for each character would put a pair of formatting
	// marks around every character, for good and on every device.
	let run: { retain: number; attributes?: Record<string, unknown> } | undefined;
	let runChange = "";
	const retain = (length: number, attributes?: Record<string, unknown>) => {
		const own = attributes ? canonicalContent(attributes) : "";
		if (run && run === ops.at(-1) && own === runChange) run.retain += length;
		else {
			run = { retain: length, ...(attributes && { attributes }) };
			runChange = own;
			ops.push(run);
		}
	};
	const keep = (from: Unit, to: Unit) => {
		if (from.type && to.node) {
			if (canonicalContent(from.node) !== canonicalContent(to.node))
				change(from.type, to.node);
			retain(1);
		} else retain(from.length, marksChange(from.marks, to.marks));
	};
	for (let i = 0; i < head; i += 1) keep(here[i] as Unit, there[i] as Unit);
	// Between the common start and end, an inline element both have (a link) stays too: only the text around it is put new.
	const middleHere = here.slice(head, here.length - tail);
	const middleThere = there.slice(head, there.length - tail);
	// Only the elements are matched: the characters of a long block would be too many to pair.
	const elementsHere = [...middleHere.keys()].filter(
		(i) => middleHere[i]?.type,
	);
	const elementsThere = [...middleThere.keys()].filter(
		(j) => middleThere[j]?.node,
	);
	const stays = common(
		elementsHere.map((i) => middleHere[i]?.key as string),
		elementsThere.map((j) => middleThere[j]?.key as string),
	).map(([x, y]): [number, number] => [
		elementsHere[x] as number,
		elementsThere[y] as number,
	]);
	stays.push([middleHere.length, middleThere.length]);
	let a = 0;
	let b = 0;
	for (const [x, y] of stays) {
		const gone = middleHere
			.slice(a, x)
			.reduce((sum, unit) => sum + unit.length, 0);
		if (gone > 0) ops.push({ delete: gone });
		const added = middleThere.slice(b, y);
		if (added.length > 0) ops.push(...insertOf(nodesOf(added)));
		if (x < middleHere.length)
			keep(middleHere[x] as Unit, middleThere[y] as Unit);
		a = x + 1;
		b = y + 1;
	}
	for (let i = tail; i > 0; i -= 1)
		keep(here[here.length - i] as Unit, there[there.length - i] as Unit);
	// Unsanitised: a line break at the end of the text is part of the version.
	element.applyDelta(ops as never, { sanitize: false });
}

/**
 * One pass over the page: the blocks both have stay, paired ones are changed in place, the rest is deleted and put in.
 * Returns the places in `blocks` of the blocks changed in place.
 */
function applyBlocks(content: Y.XmlText, blocks: Node[]): number[] {
	const types = (content.toDelta() as { insert: Y.XmlText }[]).map(
		(op) => op.insert,
	);
	// Read from a type with nothing in it, there is one bare text that is not there.
	const current = types.length > 0 ? (blocksOf(content) as Node[]) : [];
	const kept = common(
		current.map(canonicalContent),
		blocks.map(canonicalContent),
	);
	kept.push([current.length, blocks.length]);
	const ops: unknown[] = [];
	const changed: number[] = [];
	let i = 0;
	let j = 0;
	for (const [keptHere, keptThere] of kept) {
		const here = current.slice(i, keptHere);
		const there = blocks.slice(j, keptThere);
		const pairs = pairUp(here, there);
		pairs.push([here.length, there.length]);
		let a = 0;
		let b = 0;
		for (const [pairHere, pairThere] of pairs) {
			if (pairHere > a) ops.push({ delete: pairHere - a });
			if (pairThere > b) ops.push(...insertOf(there.slice(b, pairThere)));
			if (pairHere < here.length) {
				try {
					change(types[i + pairHere] as Y.XmlText, there[pairThere] as Node);
				} catch {
					// Half changed: the check afterwards finds it and puts the block in new.
				}
				changed.push(j + pairThere);
				ops.push({ retain: 1 });
			}
			a = pairHere + 1;
			b = pairThere + 1;
		}
		if (keptHere < current.length) ops.push({ retain: 1 });
		i = keptHere + 1;
		j = keptThere + 1;
	}
	content.applyDelta(ops as never);
	return changed;
}

/**
 * Makes `content` read as `blocks`. Blocks that are the same are not touched; a block of text that differs is changed in
 * place, and put in new where that did not give exactly the version; anything else is replaced.
 */
export function replaceBlocks(content: Y.XmlText, blocks: unknown[]): void {
	const delta = content.toDelta() as { insert: unknown }[];
	// A page holds one embedded type per block. Anything else is replaced as a whole.
	if (!delta.every((op) => op.insert instanceof Y.XmlText)) {
		content.delete(0, content.length);
		if (blocks.length > 0)
			content.applyDelta(insertOf(blocks as Node[]) as never);
		return;
	}
	const wanted = blocks as Node[];
	const changed = applyBlocks(content, wanted);
	if (changed.length === 0) return;
	const result = blocksOf(content) as Node[];
	const ops: unknown[] = [];
	let at = 0;
	for (const place of changed) {
		const read = result[place];
		if (read && canonicalContent(read) === canonicalContent(wanted[place]))
			continue;
		if (place > at) ops.push({ retain: place - at });
		ops.push({ delete: 1 }, ...insertOf([wanted[place] as Node]));
		at = place + 1;
	}
	if (ops.length > 0) content.applyDelta(ops as never);
}

/**
 * Puts the version back into its page. Returns the id of the version that holds the page as it was (restoring that one
 * undoes this), or null when there was nothing on the page: a blank page is no version. Throws, and leaves the page alone, when the page cannot be edited or that copy cannot be saved.
 */
export function restoreVersion(
	versions: NoteVersions,
	live: NotesLive,
	id: string,
	noteId: string,
	device: string,
): { keptId: string | null } {
	// An editor can only type into a block: a version with nothing in it becomes one empty paragraph.
	const elements = versions
		.content(id)
		.filter((node) => Array.isArray((node as Node).children));
	const blocks =
		elements.length > 0 ? elements : [{ type: "p", children: [{ text: "" }] }];
	let keptId: string | null = null;
	live.edit(
		noteId,
		// The owner's own doing: nobody else came into the page.
		null,
		(content) => replaceBlocks(content, blocks),
		{
			device,
			before(content, last) {
				const current = blocksOf(content);
				if (isBlankPage(current)) return;
				keptId = versions.save({
					noteId,
					...last,
					reason: "restore",
					json: canonicalContent(current),
				});
			},
		},
	);
	return { keptId };
}
