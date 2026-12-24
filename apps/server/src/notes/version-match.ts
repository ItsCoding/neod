import { NOTES_INLINE_TYPES, NOTES_TEXT_TYPES } from "@neo/shared";
import { canonicalContent } from "./versions.js";

// Which top-level block of a page is which block of a version, keeping the order: the pairs that are together the most
// alike. A short stretch is weighed pair by pair. A long one is first cut at pairs found by what the blocks hold (the same
// block, the same or some of the same words), so that lines added or deleted far above do not matter; the time stays
// bounded. A block that moved has no partner.

export type Node = Record<string, unknown> & {
	text?: string;
	children?: Node[];
};

/**
 * Whether an element holds text and inline elements only: a block that holds blocks has no text of its own. Yjs keeps no
 * empty text, so a paragraph that is only a link holds only the link.
 */
export const textual = (node: Node): boolean =>
	Array.isArray(node.children) &&
	node.children.some(
		(child) =>
			typeof child.text === "string" ||
			child.neoInline === true ||
			NOTES_INLINE_TYPES.has(child.type as string),
	);

/** The type is an attribute like the others, so a text block can become another kind of text block in place. */
const patchable = (a: Block, b: Block): boolean =>
	a.textual &&
	b.textual &&
	(a.type === b.type ||
		(NOTES_TEXT_TYPES.has(a.type) && NOTES_TEXT_TYPES.has(b.type)));

const plainText = (node: Node): string =>
	node.text ?? (node.children ?? []).map(plainText).join("");

interface Block {
	canon: string;
	type: string;
	textual: boolean;
	text: string;
	words: Map<string, number>;
	total: number;
	/** Set only when this id is on exactly one element of each of the two pages. */
	id?: string;
}

/** How often each id is used on a page, at any depth. */
function idCounts(nodes: Node[]): Map<string, number> {
	const counts = new Map<string, number>();
	const stack = [...nodes];
	while (stack.length > 0) {
		const node = stack.pop() as Node;
		if (typeof node.id === "string")
			counts.set(node.id, (counts.get(node.id) ?? 0) + 1);
		for (const child of node.children ?? []) stack.push(child);
	}
	return counts;
}

function blockOf(node: Node): Block {
	const text = plainText(node);
	const words = new Map<string, number>();
	let total = 0;
	for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
		words.set(word, (words.get(word) ?? 0) + 1);
		total += 1;
	}
	return {
		canon: canonicalContent(node),
		type: String(node.type),
		textual: textual(node),
		text,
		words,
		total,
	};
}

/** No more of a text's start and end is compared than this: long blocks often start the same. */
const COMPARED = 300;

/**
 * How many characters two texts share at their start and end, and whether as many as are looked at do so at both.
 */
function sharedEnds(a: string, b: string): { shared: number; full: boolean } {
	const length = Math.min(a.length, b.length);
	const most = Math.min(length, COMPARED);
	let head = 0;
	while (head < most && a[head] === b[head]) head += 1;
	const rest = Math.min(length - head, COMPARED);
	let tail = 0;
	while (tail < rest && a[a.length - 1 - tail] === b[b.length - 1 - tail])
		tail += 1;
	return {
		shared: head + tail,
		full: head === COMPARED && tail === COMPARED,
	};
}

/** Less alike than this, two blocks are not taken to be the same one for their words. */
const ALIKE = 0.2;

/** 0 to 1: the share of words both have, or of the start and end where that says more (one word, or no spaces). */
function likeness(a: Block, b: Block): number {
	const longer = Math.max(a.text.length, b.text.length);
	if (longer === 0) return 0;
	const [few, many] = a.words.size <= b.words.size ? [a, b] : [b, a];
	let both = 0;
	for (const [word, count] of few.words)
		both += Math.min(count, many.words.get(word) ?? 0);
	const words = a.total + b.total > 0 ? (2 * both) / (a.total + b.total) : 0;
	const ends = sharedEnds(a.text, b.text);
	// A long text without spaces that starts and ends the same is taken for half the same, whatever its words say.
	const found = Math.max(words, ends.shared / longer, ends.full ? 0.5 : 0);
	return found < ALIKE ? 0 : found;
}

/**
 * What a pair is worth by what the two hold: 0 when nothing but their place speaks for it, below 0 when they cannot be
 * each other. A likeness counts squared, so that one good pair beats several chance ones.
 */
function worth(a: Block, b: Block): number {
	// The same block: nothing to change. An empty line says nothing about which one it is.
	if (a.canon === b.canon) return a.textual && a.text === "" ? 0.001 : 1.21;
	if (!patchable(a, b)) return -1;
	const like = likeness(a, b);
	return like * like + (a.id !== undefined && a.id === b.id ? 0.25 : 0);
}

type Pair = [number, number];

/** How many pairs of one stretch are all compared; a longer stretch is first cut into shorter ones. */
const MAX_SCORED = 250_000;

/** Weighs every pair of a stretch (of a very long one: those near the diagonal), by content and then by place. */
function alignStretch(here: Block[], there: Block[]): Pair[] {
	const n = here.length;
	const m = there.length;
	const reach =
		n * m <= MAX_SCORED
			? m
			: Math.max(Math.floor(MAX_SCORED / (2 * n)), Math.ceil(m / n) + 1, 8);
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
			const value = worth(here[i] as Block, there[j] as Block);
			const score =
				value < 0 ? 0 : 1e6 * value + 1 - Math.abs(i / n - j / m) / 2;
			scores[j - start] = score;
			row[j - start] = Math.max(
				score > 0 ? score + rest(i + 1, j + 1) : 0,
				rest(i + 1, j),
				j < end ? (row[j - start + 1] as number) : 0,
			);
		}
	}
	const pairs: Pair[] = [];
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

/** How many blocks are looked at for one thing two blocks share: the nearest to the same place. */
const NEAREST = 6;
/** How many of a block's words are looked up: its rarest. */
const RARE = 4;
/** A start or end of this many characters finds blocks without words both have (no spaces between them). */
const END = 8;

/** The pairs of a long stretch that are sure by their content: of those found, the chain that is worth the most. */
function chain(here: Block[], there: Block[]): Pair[] {
	const index = new Map<string, number[]>();
	const keys = (block: Block): string[] => {
		const out = [`c${block.canon}`];
		if (block.id !== undefined) out.push(`i${block.id}`);
		if (block.textual && block.text !== "") {
			out.push(`t${block.text}`);
			out.push(`s${block.text.slice(0, END)}`);
			out.push(`e${block.text.slice(-END)}`);
		}
		return out;
	};
	const add = (key: string, j: number) => {
		const list = index.get(key);
		if (list) list.push(j);
		else index.set(key, [j]);
	};
	there.forEach((block, j) => {
		for (const key of keys(block)) add(key, j);
		for (const word of block.words.keys()) add(`w${word}`, j);
	});
	const n = here.length;
	const m = there.length;
	/** The most a chain ending left of a place of `there` is worth, and its last link (a Fenwick tree). */
	const top = new Float64Array(m + 1);
	const last = new Int32Array(m + 1).fill(-1);
	const links: { i: number; j: number; before: number }[] = [];
	let end = -1;
	let most = 0;
	for (let i = 0; i < n; i += 1) {
		const block = here[i] as Block;
		const rare = [...block.words.keys()]
			.map((word) => `w${word}`)
			.filter((key) => index.has(key))
			.sort(
				(a, b) =>
					(index.get(a) as number[]).length - (index.get(b) as number[]).length,
			)
			.slice(0, RARE);
		const expected = Math.round((i * m) / n);
		const found = new Set<number>();
		for (const key of [...keys(block), ...rare]) {
			const list = index.get(key);
			if (!list) continue;
			let low = 0;
			let high = list.length;
			while (low < high) {
				const middle = (low + high) >> 1;
				if ((list[middle] as number) < expected) low = middle + 1;
				else high = middle;
			}
			const first = Math.max(
				0,
				Math.min(low - NEAREST / 2, list.length - NEAREST),
			);
			for (const j of list.slice(first, first + NEAREST)) found.add(j);
		}
		// From the right, so that no chain holds two pairs of this block.
		for (const j of [...found].sort((a, b) => b - a)) {
			const value = worth(block, there[j] as Block);
			if (value <= 0) continue;
			let sum = 0;
			let before = -1;
			for (let k = j; k > 0; k -= k & -k)
				if ((top[k] as number) > sum) {
					sum = top[k] as number;
					before = last[k] as number;
				}
			sum += value + (1 - Math.abs(i / n - j / m) / 2) * 1e-6;
			const link = links.push({ i, j, before }) - 1;
			for (let k = j + 1; k <= m; k += k & -k)
				if (sum > (top[k] as number)) {
					top[k] = sum;
					last[k] = link;
				}
			if (sum > most) {
				most = sum;
				end = link;
			}
		}
	}
	const pairs: Pair[] = [];
	for (let k = end; k >= 0; ) {
		const link = links[k] as (typeof links)[number];
		pairs.push([link.i, link.j]);
		k = link.before;
	}
	return pairs.reverse();
}

export interface Match {
	/** [place on the page, place in the version], rising in both. */
	pairs: Pair[];
	/** Whether the two of a pair are the same already. */
	same(pair: Pair): boolean;
}

/** Which block of `current` becomes which of `wanted`. */
export function matchBlocks(current: Node[], wanted: Node[]): Match {
	const a = current.map(blockOf);
	const b = wanted.map(blockOf);
	const inA = idCounts(current);
	const inB = idCounts(wanted);
	for (const [blocks, nodes] of [
		[a, current],
		[b, wanted],
	] as const)
		blocks.forEach((block, i) => {
			const id = nodes[i]?.id;
			if (typeof id === "string" && inA.get(id) === 1 && inB.get(id) === 1)
				block.id = id;
		});
	const pairs: Pair[] = [];
	let head = 0;
	while (
		head < a.length &&
		head < b.length &&
		a[head]?.canon === b[head]?.canon
	)
		pairs.push([head, head++]);
	let endA = a.length;
	let endB = b.length;
	while (
		endA > head &&
		endB > head &&
		a[endA - 1]?.canon === b[endB - 1]?.canon
	)
		pairs.push([--endA, --endB]);
	const todo: [number, number, number, number][] = [[head, endA, head, endB]];
	while (todo.length > 0) {
		const [a0, a1, b0, b1] = todo.pop() as (typeof todo)[number];
		if (a0 === a1 || b0 === b1) continue;
		const here = a.slice(a0, a1);
		const there = b.slice(b0, b1);
		const anchors =
			here.length * there.length > MAX_SCORED ? chain(here, there) : [];
		if (anchors.length === 0) {
			for (const [i, j] of alignStretch(here, there))
				pairs.push([a0 + i, b0 + j]);
			continue;
		}
		let i0 = a0;
		let j0 = b0;
		for (const [i, j] of anchors) {
			todo.push([i0, a0 + i, j0, b0 + j]);
			pairs.push([a0 + i, b0 + j]);
			i0 = a0 + i + 1;
			j0 = b0 + j + 1;
		}
		todo.push([i0, a1, j0, b1]);
	}
	pairs.sort((x, y) => x[0] - y[0]);
	return { pairs, same: ([i, j]) => a[i]?.canon === b[j]?.canon };
}
