import {
	NOTES_INLINE_TYPES,
	NOTES_TEXT_TYPES,
	NOTES_YJS_CONTENT_KEY,
} from "@neo/shared";
import { slateNodesToInsertDelta, yTextToSlateElement } from "@slate-yjs/core";
import * as Y from "yjs";
import type { NotesLive } from "./events.js";
import { blocksOf } from "./version-keeper.js";
import { canonicalContent, type NoteVersions } from "./versions.js";

// A restore is one ordinary edit of the page: only the top-level blocks that differ are touched, and a block of text is
// changed in place, so what a device types meanwhile (also one that was offline for days) stays. Lost can be what is typed
// into a table, a code block, another block that holds blocks, or a block the version does not have. The page as it was is
// kept first; without that copy nothing happens.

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
function shared(a: string, b: string): number {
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

/** Looking for the best pairs compares every block with every other; beyond this only the places count. */
const MAX_SCORED = 40_000;

/**
 * Which block of a differing stretch becomes which, in order: one with the same `id`; else the one at the same place when
 * the counts are equal; and, as the pages neod writes carry no ids, one whose text is at least half the same.
 */
function pairUp(here: Node[], there: Node[]): [number, number][] {
	const n = here.length;
	const m = there.length;
	if (n === 0 || m === 0) return [];
	if (n * m > MAX_SCORED)
		return n === m
			? here.flatMap((node, i): [number, number][] =>
					patchable(node, there[i] as Node) ? [[i, i]] : [],
				)
			: [];
	const texts = [here.map(plainText), there.map(plainText)] as const;
	const score = (i: number, j: number): number => {
		const a = here[i] as Node;
		const b = there[j] as Node;
		if (!patchable(a, b)) return 0;
		if (typeof a.id === "string" && a.id === b.id) return 1e9;
		const x = texts[0][i] as string;
		const y = texts[1][j] as string;
		const same = shared(x, y);
		if (n === m && i === j) return 1 + same;
		const shorter = Math.min(x.length, y.length);
		return shorter > 0 && same * 2 >= shorter ? same : 0;
	};
	const scores = Array.from({ length: n }, (_, i) =>
		Array.from({ length: m }, (_, j) => score(i, j)),
	);
	const best = Array.from({ length: n + 1 }, () =>
		new Array<number>(m + 1).fill(0),
	);
	const at = (i: number, j: number) => best[i]?.[j] ?? 0;
	const paired = (i: number, j: number) => {
		const own = scores[i]?.[j] ?? 0;
		return own > 0 ? own + at(i + 1, j + 1) : -1;
	};
	for (let i = n - 1; i >= 0; i -= 1)
		for (let j = m - 1; j >= 0; j -= 1)
			(best[i] as number[])[j] = Math.max(
				paired(i, j),
				at(i + 1, j),
				at(i, j + 1),
			);
	const pairs: [number, number][] = [];
	for (let i = 0, j = 0; i < n && j < m; ) {
		if (at(i, j) === paired(i, j)) pairs.push([i++, j++]);
		else if (at(i, j) === at(i + 1, j)) i += 1;
		else j += 1;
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
 * what differs between the common start and end is replaced. So what a device types into it meanwhile stays.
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
	const keep = (from: Unit, to: Unit) => {
		if (from.type && to.node) {
			if (canonicalContent(from.node) !== canonicalContent(to.node))
				change(from.type, to.node);
			ops.push({ retain: 1 });
			return;
		}
		const attributes = marksChange(from.marks, to.marks);
		ops.push({ retain: from.length, ...(attributes && { attributes }) });
	};
	for (let i = 0; i < head; i += 1) keep(here[i] as Unit, there[i] as Unit);
	const gone = here
		.slice(head, here.length - tail)
		.reduce((sum, unit) => sum + unit.length, 0);
	if (gone > 0) ops.push({ delete: gone });
	const added = there.slice(head, there.length - tail);
	if (added.length > 0) ops.push(...insertOf(nodesOf(added)));
	for (let i = tail; i > 0; i -= 1)
		keep(here[here.length - i] as Unit, there[there.length - i] as Unit);
	// Unsanitised: a line break at the end of the text is part of the version.
	element.applyDelta(ops as never, { sanitize: false });
}

/**
 * One pass over the page: the blocks both have stay, paired ones are changed in place (not those whose place in `blocks` is
 * in `anew`), the rest is deleted and put in. Returns the places of the blocks changed in place.
 */
function applyBlocks(
	content: Y.XmlText,
	blocks: Node[],
	anew: ReadonlySet<number>,
): number[] {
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
		const pairs = pairUp(here, there).filter(([, b]) => !anew.has(j + b));
		pairs.push([here.length, there.length]);
		let a = 0;
		let b = 0;
		for (const [pairHere, pairThere] of pairs) {
			if (pairHere > a) ops.push({ delete: pairHere - a });
			if (pairThere > b) ops.push(...insertOf(there.slice(b, pairThere)));
			if (pairHere < here.length) {
				change(types[i + pairHere] as Y.XmlText, there[pairThere] as Node);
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
 * The places that must be put in new: a change in place is tried on a copy of the page first, and one after which the block
 * does not read exactly as in the version is not used.
 */
function failedInPlace(content: Y.XmlText, blocks: Node[]): Set<number> {
	const anew = new Set<number>();
	const wanted = blocks.map(canonicalContent);
	const state = Y.encodeStateAsUpdate(content.doc as Y.Doc);
	for (;;) {
		const copy = new Y.Doc();
		try {
			Y.applyUpdate(copy, state);
			const page = copy.get(NOTES_YJS_CONTENT_KEY, Y.XmlText);
			const changed = applyBlocks(page, blocks, anew);
			const result = blocksOf(page).map(canonicalContent);
			const wrong = changed.filter((place) => result[place] !== wanted[place]);
			if (wrong.length === 0) return anew;
			for (const place of wrong) anew.add(place);
		} catch {
			// Something in a block that cannot be changed in place: then none is.
			return new Set(blocks.keys());
		} finally {
			copy.destroy();
		}
	}
}

/**
 * Makes `content` read as `blocks`. Blocks that are the same are not touched; a block of text that differs is changed in
 * place where that gives exactly the version; anything else is replaced.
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
	applyBlocks(content, wanted, failedInPlace(content, wanted));
}

/**
 * Puts the version back into its page. Returns the id of the version that holds the page as it was (restoring that one
 * undoes this). Throws, and leaves the page alone, when the page cannot be edited or that copy cannot be saved.
 */
export function restoreVersion(
	versions: NoteVersions,
	live: NotesLive,
	id: string,
	noteId: string,
	device: string,
): { keptId: string } {
	// An editor can only type into a block: a version with nothing in it becomes one empty paragraph.
	const elements = versions
		.content(id)
		.filter((node) => Array.isArray((node as Node).children));
	const blocks =
		elements.length > 0 ? elements : [{ type: "p", children: [{ text: "" }] }];
	let keptId = "";
	live.edit(
		noteId,
		// The owner's own doing: nobody else came into the page.
		null,
		(content) => replaceBlocks(content, blocks),
		{
			device,
			before(content, last) {
				keptId = versions.save({
					noteId,
					...last,
					reason: "restore",
					json: canonicalContent(blocksOf(content)),
				});
			},
		},
	);
	return { keptId };
}
