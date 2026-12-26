import {
	isBlankPage,
	isTooDeepForVersion,
	NeoError,
	NOTES_TOO_DEEP,
} from "@neo/shared";
import { slateNodesToInsertDelta, yTextToSlateElement } from "@slate-yjs/core";
import * as Y from "yjs";
import { keepReferences } from "../memory/pages/doc.js";
import type { NotesLive } from "./events.js";
import { blocksOf } from "./version-keeper.js";
import { matchBlocks, type Node, textual } from "./version-match.js";
import { canonicalContent, type NoteVersions } from "./versions.js";

// A restore is one ordinary edit of the page: only the top-level blocks that differ are touched, and a block of text is
// changed in place, so what a device types meanwhile (also one that was offline for days) stays. Lost can be what is typed
// into a table, a code block, another block that holds blocks, or a block or link the version does not have. The page as it
// was is kept first; without that copy nothing happens.

/**
 * A block with more text than this is not changed in place: taking it apart character by character costs hundreds of
 * times its size in memory.
 */
const MAX_IN_PLACE = 500_000;

const textLength = (node: Node): number =>
	node.text?.length ??
	(node.children ?? []).reduce((sum, child) => sum + textLength(child), 0);

/** Finding what two lists share is a table of one times the other. */
const MAX_PAIRS = 4_000_000;

/** The pairs [in a, in b] of the longest common sequence; of lists too long for that, those found in one pass. */
function common(a: string[], b: string[]): [number, number][] {
	const pairs: [number, number][] = [];
	const n = a.length;
	const m = b.length;
	if (n * m > MAX_PAIRS) {
		for (let i = 0, j = 0; i < n && j < m; i += 1) {
			const found = b.indexOf(a[i] as string, j);
			if (found < 0) continue;
			pairs.push([i, found]);
			j = found + 1;
		}
		return pairs;
	}
	const width = m + 1;
	const best = new Uint32Array((n + 1) * width);
	const at = (i: number, j: number) => best[i * width + j] as number;
	for (let i = n - 1; i >= 0; i -= 1)
		for (let j = m - 1; j >= 0; j -= 1)
			best[i * width + j] =
				a[i] === b[j]
					? at(i + 1, j + 1) + 1
					: Math.max(at(i + 1, j), at(i, j + 1));
	for (let i = 0, j = 0; i < n && j < m; ) {
		if (a[i] === b[j]) pairs.push([i++, j++]);
		else if (at(i + 1, j) >= at(i, j + 1)) i += 1;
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
	// First the elements with the same address (the same link), then, between those, the ones of the same type.
	const addressed = (unit: Unit | undefined) =>
		`${unit?.key} ${String(unit?.node?.url)}`;
	const sure = common(
		elementsHere.map((i) => addressed(middleHere[i])),
		elementsThere.map((j) => addressed(middleThere[j])),
	);
	sure.push([elementsHere.length, elementsThere.length]);
	const stays: [number, number][] = [];
	let fromHere = 0;
	let fromThere = 0;
	for (const [toHere, toThere] of sure) {
		for (const [x, y] of common(
			elementsHere
				.slice(fromHere, toHere)
				.map((i) => middleHere[i]?.key as string),
			elementsThere
				.slice(fromThere, toThere)
				.map((j) => middleThere[j]?.key as string),
		))
			stays.push([
				elementsHere[fromHere + x] as number,
				elementsThere[fromThere + y] as number,
			]);
		if (toHere < elementsHere.length)
			stays.push([
				elementsHere[toHere] as number,
				elementsThere[toThere] as number,
			]);
		fromHere = toHere + 1;
		fromThere = toThere + 1;
	}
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
	const matched = matchBlocks(current, blocks);
	const { same } = matched;
	// Unpaired, it is deleted and put in like a block the other side lacks.
	const pairs = matched.pairs.filter(
		(pair) =>
			same(pair) ||
			Math.max(
				textLength(current[pair[0]] as Node),
				textLength(blocks[pair[1]] as Node),
			) <= MAX_IN_PLACE,
	);
	const ops: unknown[] = [];
	const changed: number[] = [];
	let i = 0;
	let j = 0;
	for (const pair of [...pairs, [current.length, blocks.length] as const]) {
		const [here, there] = pair;
		if (here > i) ops.push({ delete: here - i });
		if (there > j) ops.push(...insertOf(blocks.slice(j, there)));
		if (here < current.length) {
			if (!same([here, there])) {
				try {
					change(types[here] as Y.XmlText, blocks[there] as Node);
				} catch {
					// Half changed: the check afterwards finds it and puts the block in new.
				}
				changed.push(there);
			}
			ops.push({ retain: 1 });
		}
		i = here + 1;
		j = there + 1;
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
		(content) => {
			// Said here, before anything reads the page as a version: it could not be kept first.
			if (isTooDeepForVersion(blocksOf(content)))
				throw new NeoError("INVALID", NOTES_TOO_DEEP);
			// the paragraphs of Memory on the page stay: their references are neod's, not the version's
			replaceBlocks(content, keepReferences(blocksOf(content), blocks));
		},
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
