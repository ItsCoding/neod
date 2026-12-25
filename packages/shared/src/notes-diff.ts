// Compares two versions of a page (Plate/Slate children, taken as unknown JSON) into one marked tree, in reading order, that
// the editor can show. Pure; the inputs are never modified and the output shares no object with them.
//
// Every element and every text of the result carries `neoDiff`. A changed one whose own attributes differ (not only its
// content) also carries `neoDiffAttributes` (their names) and `neoDiffWas` (the old values of those that existed before).
// Leaving out the `added` nodes and putting the old values back gives the page as it was; leaving out the `removed` ones
// gives the page as it is (text and types; `id` is not compared).
//
// The inputs may be hostile: every walk over unbounded depth is a loop, and finding pairs is paid from a work budget.

export const DIFF_KEY = "neoDiff";
export const DIFF_ATTRIBUTES_KEY = "neoDiffAttributes";
export const DIFF_WAS_KEY = "neoDiffWas";

export type DiffMark = "same" | "added" | "removed" | "changed";

export interface DiffInfo {
	neoDiff: DiffMark;
	neoDiffAttributes?: string[];
	neoDiffWas?: Record<string, unknown>;
}

export interface DiffText extends DiffInfo {
	text: string;
	[attribute: string]: unknown;
}

export interface DiffElement extends DiffInfo {
	/** Never empty. */
	children: DiffNode[];
	type?: unknown;
	[attribute: string]: unknown;
}

export type DiffNode = DiffElement | DiffText;

export interface DiffSummary {
	/** A whole added or removed part counts once; changed counts the innermost changed blocks. */
	added: number;
	removed: number;
	changed: number;
}

export interface PageDiff {
	content: DiffNode[];
	summary: DiffSummary;
	/** True when the pages were over a limit and only whole top-level blocks were compared. */
	coarse: boolean;
}

export interface DiffOptions {
	/** Top-level blocks of either page. */
	maxBlocks?: number;
	maxDepth?: number;
	/** Elements and texts, in either page. */
	maxNodes?: number;
	/** How much may be spent on finding pairs, roughly in compared words. */
	work?: number;
}

const DEFAULTS = {
	maxBlocks: 3000,
	maxDepth: 128,
	maxNodes: 200_000,
	work: 20_000_000,
};
// Nothing is read past these: far above any real page, and the end of a cycle.
const HARD_LIMIT = 8_000_000;
const READ_DEPTH = 200_000;
/** Cells of one exact alignment. */
const MAX_TABLE = 1_000_000;

const RESERVED = new Set([
	"__proto__",
	DIFF_KEY,
	DIFF_ATTRIBUTES_KEY,
	DIFF_WAS_KEY,
]);
/** The elements inside a line that neod knows; a later one says so itself with `neoInline`. */
export const NOTES_INLINE_TYPES: ReadonlySet<string> = new Set([
	"a",
	"date",
	"footnoteReference",
	"inline_equation",
	"mention",
	"mention_input",
	"slash_input",
]);
const MEDIA_TYPES = new Set(["audio", "file", "img", "media_embed", "video"]);
/** Text blocks that can be turned into one another. */
export const NOTES_TEXT_TYPES: ReadonlySet<string> = new Set([
	"p",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"blockquote",
	"callout",
	"toggle",
]);

interface Node {
	/** Null for an element. */
	text: string | null;
	/** Own attributes, without `text` and `children`. */
	attrs: Record<string, unknown>;
	/** Canonical JSON of each attribute but `id`. */
	keys: Map<string, string>;
	children: Node[];
	/** Equal for two nodes exactly when their subtrees are equal. */
	sig: number;
	/** Equal for two nodes exactly when their own attributes (not `id`) are. */
	style: number;
	inline: boolean;
	bag?: Map<string, number>;
}

interface Page {
	roots: Node[];
	nodes: number;
	depth: number;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A copy of a JSON value and its canonical text, without recursion. */
function copyValue(
	value: unknown,
	left: { values: number },
	withJson = true,
): { copy: unknown; json: string } {
	const json: string[] = [];
	const holder: { copy?: unknown } = {};
	type Task =
		| string
		| {
				value: unknown;
				into: Record<string, unknown> | unknown[];
				key: string;
		  };
	const tasks: Task[] = [{ value, into: holder, key: "copy" }];
	while (tasks.length > 0) {
		const task = tasks.pop() as Task;
		if (typeof task === "string") {
			json.push(task);
			continue;
		}
		const { into, key } = task;
		const source = task.value;
		let copy: unknown = null;
		if (--left.values < 0) json.push("null");
		else if (Array.isArray(source)) {
			const list: unknown[] = [];
			copy = list;
			json.push("[");
			tasks.push("]");
			for (let i = Math.min(source.length, left.values) - 1; i >= 0; i--) {
				tasks.push({ value: source[i], into: list, key: String(i) }, ",");
			}
		} else if (isObject(source)) {
			const object: Record<string, unknown> = {};
			copy = object;
			json.push("{");
			tasks.push("}");
			const names = Object.keys(source)
				.filter((k) => k !== "__proto__" && source[k] !== undefined)
				.sort();
			for (let i = names.length - 1; i >= 0; i--) {
				const name = names[i] as string;
				tasks.push(
					{ value: source[name], into: object, key: name },
					`${JSON.stringify(name)}:`,
					",",
				);
			}
		} else {
			if (
				typeof source === "string" ||
				typeof source === "boolean" ||
				(typeof source === "number" && Number.isFinite(source))
			)
				copy = source;
			if (withJson) json.push(JSON.stringify(copy));
		}
		(into as Record<string, unknown>)[key] = copy;
	}
	return { copy: holder.copy, json: json.join("") };
}

/** Reads one page into nodes. `ids` numbers equal subtrees alike, across both pages. */
function read(input: unknown, ids: Map<string, number>): Page {
	const left = { values: HARD_LIMIT };
	const page: Page = { roots: [], nodes: 0, depth: 0 };
	const order: Node[] = [];
	const stack: { raw: unknown; into: Node[]; depth: number }[] = [];
	const push = (list: unknown[], into: Node[], depth: number) => {
		for (let i = Math.min(list.length, left.values) - 1; i >= 0; i--)
			stack.push({ raw: list[i], into, depth });
	};
	if (Array.isArray(input)) push(input, page.roots, 1);
	while (stack.length > 0) {
		const { raw, into, depth } = stack.pop() as (typeof stack)[number];
		if (!isObject(raw) || --left.values < 0) continue;
		const isText = typeof raw.text === "string" && !Array.isArray(raw.children);
		const node: Node = {
			text: isText ? (raw.text as string) : null,
			attrs: {},
			keys: new Map(),
			children: [],
			sig: 0,
			style: 0,
			inline: isText,
		};
		for (const name of Object.keys(raw).sort()) {
			if (RESERVED.has(name) || raw[name] === undefined) continue;
			if (name === (isText ? "text" : "children")) continue;
			// Left in the stored page by a paste (Plate's carrier for an id to take over); nothing shows it.
			if (name === "_id") continue;
			const { copy, json } = copyValue(raw[name], left);
			node.attrs[name] = copy;
			if (name !== "id") node.keys.set(name, json);
		}
		if (!isText)
			node.inline =
				raw.neoInline === true || NOTES_INLINE_TYPES.has(raw.type as string);
		into.push(node);
		order.push(node);
		page.nodes++;
		page.depth = Math.max(page.depth, depth);
		if (!isText && Array.isArray(raw.children) && depth < READ_DEPTH)
			push(raw.children, node.children, depth + 1);
	}
	const number = (key: string) => {
		let id = ids.get(key);
		if (id === undefined) {
			id = ids.size;
			ids.set(key, id);
		}
		return id;
	};
	// Parents come before their children in `order`, so backwards the children are numbered first.
	for (let i = order.length - 1; i >= 0; i--) {
		const node = order[i] as Node;
		let style = "";
		for (const [name, json] of node.keys)
			style += `,${JSON.stringify(name)}:${json}`;
		node.style = number(`s${style}`);
		const kind = node.text === null ? "e" : `t${JSON.stringify(node.text)}`;
		node.sig = number(
			`${kind} ${node.style}|${node.children.map((c) => c.sig).join(" ")}`,
		);
	}
	return page;
}

const copyOf = (value: unknown) =>
	copyValue(value, { values: HARD_LIMIT }, false).copy;

function output(node: Node, mark: DiffMark): DiffNode {
	// A second copy, so that two places of the result never share an attribute.
	const attrs = copyOf(node.attrs) as Record<string, unknown>;
	return node.text === null
		? { ...attrs, [DIFF_KEY]: mark, children: [] }
		: { ...attrs, text: node.text, [DIFF_KEY]: mark };
}

const emptyText = (mark: DiffMark): DiffText => ({
	text: "",
	[DIFF_KEY]: mark,
});

/** The whole subtree, every node with the same mark. */
function whole(root: Node, mark: DiffMark): DiffNode {
	const result = output(root, mark);
	const stack: [Node, DiffNode][] = [[root, result]];
	while (stack.length > 0) {
		const [node, out] = stack.pop() as [Node, DiffNode];
		if (node.text !== null) continue;
		const children = (out as DiffElement).children;
		for (const child of node.children) {
			const copy = output(child, mark);
			children.push(copy);
			stack.push([child, copy]);
		}
		if (children.length === 0) children.push(emptyText(mark));
	}
	return result;
}

/** Says which attributes of a pair differ, if any. */
function noteAttributes(out: DiffNode, a: Node, b: Node): boolean {
	const names = [...new Set([...a.keys.keys(), ...b.keys.keys()])]
		.filter((name) => a.keys.get(name) !== b.keys.get(name))
		.sort();
	if (names.length === 0) return false;
	const was: Record<string, unknown> = {};
	for (const name of names)
		if (a.keys.has(name)) was[name] = copyOf(a.attrs[name]);
	out.neoDiff = "changed";
	out.neoDiffAttributes = names;
	out.neoDiffWas = was;
	return true;
}

type Kind = "text" | "blocks" | "void" | "empty";

function kindOf(node: Node): Kind {
	const type = node.attrs.type as string;
	if (MEDIA_TYPES.has(type) || type === "hr" || node.attrs.neoVoid === true)
		return "void";
	if (node.children.length === 0) return "empty";
	return node.children.some((c) => c.inline) ? "text" : "blocks";
}

/** May these two be shown as one element that changed? */
function compatible(a: Node, b: Node): boolean {
	if (a.text !== null || b.text !== null) return false;
	const kind = kindOf(a);
	if (kind !== kindOf(b) || a.inline !== b.inline) return false;
	const from = a.attrs.type as string;
	const to = b.attrs.type as string;
	if (kind === "void" && MEDIA_TYPES.has(from))
		return from === to && a.keys.get("url") === b.keys.get("url");
	if (a.keys.get("type") === b.keys.get("type")) return true;
	if (kind !== "text") return false;
	return (
		(NOTES_TEXT_TYPES.has(from) && NOTES_TEXT_TYPES.has(to)) ||
		(["td", "th"].includes(from) && ["td", "th"].includes(to))
	);
}

/** As above, for containers too: a cell can turn into a header cell. */
const pairable = (a: Node, b: Node) =>
	compatible(a, b) ||
	(a.text === null &&
		b.text === null &&
		kindOf(a) === "blocks" &&
		kindOf(b) === "blocks" &&
		["td", "th"].includes(a.attrs.type as string) &&
		["td", "th"].includes(b.attrs.type as string));

// Words, one character each of the scripts that write without spaces, runs of spaces, and single signs as a reader sees them.
const TOKEN =
	/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}]\p{M}*|[\p{L}\p{M}\p{N}_]+|\s+|\P{M}(?:\p{M}|\p{Emoji_Modifier}|\u200d\P{M})*|\p{M}+/gu;

interface Budget {
	left: number;
}

const BAG_SIZE = 200;

/** The words under a node, with their counts (the first few hundred). */
function bagOf(node: Node, budget: Budget): Map<string, number> {
	if (node.bag) return node.bag;
	const bag = new Map<string, number>();
	const stack = [node];
	let words = 0;
	while (stack.length > 0 && words < BAG_SIZE) {
		const next = stack.pop() as Node;
		budget.left--;
		if (next.text === null) {
			for (let i = next.children.length - 1; i >= 0; i--)
				stack.push(next.children[i] as Node);
			continue;
		}
		for (const [word] of next.text.slice(0, 4000).matchAll(TOKEN)) {
			if (word.trim() === "") continue;
			bag.set(word, (bag.get(word) ?? 0) + 1);
			if (++words >= BAG_SIZE) break;
		}
	}
	budget.left -= words;
	node.bag = bag;
	return bag;
}

const count = (bag: Map<string, number>) => {
	let total = 0;
	for (const n of bag.values()) total += n;
	return total;
};

/** How good a pair is: 0 for none. Equal ones beat similar ones, long ones beat short ones. */
function score(a: Node, b: Node, budget: Budget): number {
	if (a.sig === b.sig) {
		if (budget.left <= 0) return 1;
		const words = count(bagOf(a, budget));
		return words === 0 ? 0.5 : 2 + Math.min(words, 50) / 10;
	}
	if (budget.left <= 0 || !pairable(a, b)) return 0;
	const one = bagOf(a, budget);
	const two = bagOf(b, budget);
	const total = count(one) + count(two);
	budget.left -= 1 + one.size;
	let similar: number;
	if (total === 0) similar = 0.5;
	else {
		let shared = 0;
		for (const [word, n] of one) shared += Math.min(n, two.get(word) ?? 0);
		similar = (2 * shared) / total;
	}
	const id = a.attrs.id;
	if (typeof id === "string" && id === b.attrs.id)
		similar = Math.max(similar, 0.4);
	// Voids of the same place are the same thing with another setting.
	if (kindOf(a) === "void") similar = Math.max(similar, 0.5);
	if (similar < 0.4) return 0;
	return similar * (1 + Math.min(total / 2, 50) / 10);
}

type Pair = [number, number];

/**
 * The pairs (in order, never crossing) with the highest sum of `weigh`. With a `band`, only cells near the diagonal are
 * looked at. Null when that would be too large a table.
 */
function align(
	n: number,
	m: number,
	weigh: (i: number, j: number) => number,
	band?: number,
): Pair[] | null {
	const width = band === undefined ? m + 1 : 2 * band + 1;
	if ((n + 1) * Math.min(width, m + 1) > MAX_TABLE) return null;
	const slope = n === 0 ? 0 : m / n;
	const start = (i: number) =>
		band === undefined ? 0 : Math.max(0, Math.round(i * slope) - band);
	const end = (i: number) =>
		band === undefined ? m : Math.min(m, Math.round(i * slope) + band);
	const best: Float64Array[] = [];
	const step: Uint8Array[] = [];
	const at = (i: number, j: number) =>
		j < start(i) || j > end(i) ? 0 : (best[i] as Float64Array)[j - start(i)];
	for (let i = 0; i <= n; i++) {
		const size = Math.max(0, end(i) - start(i) + 1);
		best.push(new Float64Array(size));
		step.push(new Uint8Array(size));
		for (let j = start(i); j <= end(i); j++) {
			if (i === 0 || j === 0) continue;
			let value = at(i - 1, j) as number;
			let how = 1;
			const across = j > start(i) ? (at(i, j - 1) as number) : 0;
			if (across > value) {
				value = across;
				how = 2;
			}
			const weight = weigh(i - 1, j - 1);
			if (weight > 0 && (at(i - 1, j - 1) as number) + weight >= value) {
				value = (at(i - 1, j - 1) as number) + weight;
				how = 3;
			}
			(best[i] as Float64Array)[j - start(i)] = value;
			(step[i] as Uint8Array)[j - start(i)] = how;
		}
	}
	const pairs: Pair[] = [];
	let i = n;
	let j = m;
	while (i > 0 && j > 0) {
		const how =
			j < start(i) || j > end(i)
				? j > end(i)
					? 2
					: 1
				: (step[i] as Uint8Array)[j - start(i)];
		if (how === 3) {
			pairs.push([--i, --j]);
		} else if (how === 2) j--;
		else i--;
	}
	return pairs.reverse();
}

/** Equal blocks that occur once on each side, as many as keep their order. */
function uniqueAnchors(a: number[], b: number[]): Pair[] {
	const once = (list: number[]) => {
		const at = new Map<number, number>();
		list.forEach((sig, i) => {
			at.set(sig, at.has(sig) ? -1 : i);
		});
		return at;
	};
	const inA = once(a);
	const inB = once(b);
	const pairs: Pair[] = [];
	for (const [sig, i] of inA) {
		const j = inB.get(sig);
		if (i >= 0 && j !== undefined && j >= 0) pairs.push([i, j]);
	}
	// The longest rising run of the right-hand places.
	const ends: number[] = [];
	const before: number[] = [];
	pairs.forEach(([, j], k) => {
		let low = 0;
		let high = ends.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if ((pairs[ends[middle] as number] as Pair)[1] < j) low = middle + 1;
			else high = middle;
		}
		before[k] = low > 0 ? (ends[low - 1] as number) : -1;
		ends[low] = k;
	});
	const run: Pair[] = [];
	for (let k = ends.at(-1) ?? -1; k >= 0; k = before[k] as number)
		run.push(pairs[k] as Pair);
	return run.reverse();
}

/** Which blocks of two lists belong together. `fine`: similar ones too, not only equal ones. */
function pairBlocks(
	a: Node[],
	b: Node[],
	budget: Budget,
	fine: boolean,
): Pair[] {
	const pairs: Pair[] = [];
	const weigh = (i: number, j: number) => {
		const one = a[i] as Node;
		const two = b[j] as Node;
		if (!fine) return one.sig === two.sig ? 1 : 0;
		return score(one, two, budget);
	};
	// Stretches still to look at; unique equal blocks split a large one.
	const todo: [number, number, number, number, boolean][] = [
		[0, a.length, 0, b.length, true],
	];
	while (todo.length > 0) {
		let [a0, a1, b0, b1, split] = todo.pop() as (typeof todo)[number];
		while (a0 < a1 && b0 < b1 && (a[a0] as Node).sig === (b[b0] as Node).sig)
			pairs.push([a0++, b0++]);
		while (
			a0 < a1 &&
			b0 < b1 &&
			(a[a1 - 1] as Node).sig === (b[b1 - 1] as Node).sig
		)
			pairs.push([--a1, --b1]);
		const n = a1 - a0;
		const m = b1 - b0;
		if (n === 0 || m === 0) continue;
		const within = (i: number, j: number) => weigh(a0 + i, b0 + j);
		let found = (n + 1) * (m + 1) <= MAX_TABLE ? align(n, m, within) : null;
		if (!found && split) {
			const anchors = uniqueAnchors(
				a.slice(a0, a1).map((x) => x.sig),
				b.slice(b0, b1).map((x) => x.sig),
			);
			if (anchors.length > 0) {
				let fromA = a0;
				let fromB = b0;
				for (const [i, j] of anchors) {
					todo.push([fromA, a0 + i, fromB, b0 + j, true]);
					pairs.push([a0 + i, b0 + j]);
					fromA = a0 + i + 1;
					fromB = b0 + j + 1;
				}
				todo.push([fromA, a1, fromB, b1, true]);
				continue;
			}
			split = false;
		}
		// Nothing equal to hold on to: look for similar blocks close to the same place.
		if (!found && fine && budget.left > 0) found = align(n, m, within, 40);
		for (const [i, j] of found ?? []) pairs.push([a0 + i, b0 + j]);
	}
	return pairs.sort((x, y) => x[0] - y[0]);
}

interface Ctx {
	budget: Budget;
	summary: DiffSummary;
}

/** The merged list of two lists of blocks. */
function blocks(
	a: Node[],
	b: Node[],
	ctx: Ctx,
	fine: boolean,
	inCell = false,
): DiffNode[] {
	const out: DiffNode[] = [];
	// Rows of one width, columns of one number and the lines of a cell go by their place.
	const byPlace =
		fine &&
		a.length === b.length &&
		a.every((x, i) => {
			const type = x.attrs.type as string;
			return (
				(inCell || ["td", "th", "column"].includes(type)) &&
				pairable(x, b[i] as Node)
			);
		});
	const pairs: Pair[] = byPlace
		? a.map((_, i) => [i, i])
		: pairBlocks(a, b, ctx.budget, fine);
	let i = 0;
	let j = 0;
	for (const [x, y] of [...pairs, [a.length, b.length] as Pair]) {
		while (i < x) {
			out.push(whole(a[i++] as Node, "removed"));
			ctx.summary.removed++;
		}
		while (j < y) {
			out.push(whole(b[j++] as Node, "added"));
			ctx.summary.added++;
		}
		if (x < a.length) out.push(merge(a[x] as Node, b[y] as Node, ctx));
		i = x + 1;
		j = y + 1;
	}
	return out;
}

/** One element out of a pair. Only reached within the depth limit, so it may recurse. */
function merge(a: Node, b: Node, ctx: Ctx): DiffNode {
	if (a.sig === b.sig) return whole(b, "same");
	const out = output(b, "same") as DiffElement;
	const own = noteAttributes(out, a, b);
	const before = ctx.summary.added + ctx.summary.removed + ctx.summary.changed;
	const kind = kindOf(b);
	out.children =
		kind === "blocks"
			? blocks(
					a.children,
					b.children,
					ctx,
					true,
					["td", "th"].includes(b.attrs.type as string),
				)
			: inline(a.children, b.children, ctx);
	if (out.children.length === 0) out.children = [emptyText("same")];
	if (own || out.children.some((c) => c.neoDiff !== "same")) {
		out.neoDiff = "changed";
		// A container whose change is inside its blocks is not counted itself.
		const inner =
			ctx.summary.added + ctx.summary.removed + ctx.summary.changed - before;
		if (!b.inline && (kind !== "blocks" || own || inner === 0))
			ctx.summary.changed++;
	}
	return out;
}

/** A word of a text, or an inline element. */
interface Token {
	word: string | null;
	node: Node;
}

function tokens(nodes: Node[]): Token[] {
	const out: Token[] = [];
	for (const node of nodes) {
		if (node.text === null) out.push({ word: null, node });
		else
			for (const [word] of node.text.matchAll(TOKEN)) out.push({ word, node });
	}
	return out;
}

function tokenWeight(a: Token, b: Token, budget: Budget): number {
	if (a.word !== null || b.word !== null) {
		if (a.word !== b.word) return 0;
		// A space alone should not hold two sentences together.
		return (a.word as string).trim() === "" ? 0.1 : 1;
	}
	if (a.node.sig === b.node.sig) return 2;
	if (!compatible(a.node, b.node)) return 0;
	const url = a.node.keys.get("url");
	if (url !== undefined && url === b.node.keys.get("url")) return 1.5;
	return score(a.node, b.node, budget) > 0 ? 1 : 0;
}

const sameToken = (a: Token, b: Token) =>
	a.word === null
		? b.word === null && a.node.sig === b.node.sig
		: a.word === b.word;

type Op = { a?: Token; b?: Token };

/** The words and inline elements of two text blocks as one sequence, removed before added. */
function tokenOps(a: Token[], b: Token[], budget: Budget): Op[] {
	let start = 0;
	while (
		start < a.length &&
		start < b.length &&
		sameToken(a[start] as Token, b[start] as Token)
	)
		start++;
	let endA = a.length;
	let endB = b.length;
	while (
		endA > start &&
		endB > start &&
		sameToken(a[endA - 1] as Token, b[endB - 1] as Token)
	) {
		endA--;
		endB--;
	}
	const n = endA - start;
	const m = endB - start;
	let found: Pair[] = [];
	if (n * m <= budget.left) {
		budget.left -= n * m;
		found =
			align(n, m, (i, j) =>
				tokenWeight(a[start + i] as Token, b[start + j] as Token, budget),
			) ?? [];
	}
	const ops: Op[] = [];
	for (let k = 0; k < start; k++) ops.push({ a: a[k], b: b[k] });
	// A stretch of changes: everything removed, then everything added. A lone space between two changes joins it.
	let gone: Op[] = [];
	let come: Op[] = [];
	const flush = () => {
		// One by one: spread into `push`, a long list would overflow the stack.
		for (const op of gone) ops.push(op);
		for (const op of come) ops.push(op);
		gone = [];
		come = [];
	};
	let i = 0;
	let j = 0;
	const pairs: Pair[] = [...found, [n, m]];
	for (let k = 0; k < pairs.length; k++) {
		const [x, y] = pairs[k] as Pair;
		while (i < x) gone.push({ a: a[start + i++] });
		while (j < y) come.push({ b: b[start + j++] });
		if (x < n) {
			const one = a[start + x] as Token;
			const two = b[start + y] as Token;
			const next = pairs[k + 1] as Pair;
			const lone =
				one.word !== null &&
				one.word.trim() === "" &&
				(gone.length > 0 || come.length > 0) &&
				(next[0] > x + 1 || next[1] > y + 1);
			if (lone) {
				gone.push({ a: one });
				come.push({ b: two });
			} else {
				flush();
				ops.push({ a: one, b: two });
			}
		}
		i = x + 1;
		j = y + 1;
	}
	flush();
	for (let k = 0; k < a.length - endA; k++)
		ops.push({ a: a[endA + k], b: b[endB + k] });
	return ops;
}

/** The merged children of two text blocks or inline elements. */
function inline(a: Node[], b: Node[], ctx: Ctx): DiffNode[] {
	const out: DiffNode[] = [];
	// What the last text of `out` was made of: words of the same texts and mark are joined.
	let last: { key: string; text: DiffText } | null = null;
	const word = (mark: DiffMark, value: string, node: Node, was?: Node) => {
		const key = `${mark} ${node.style} ${was?.style}`;
		if (last?.key === key) {
			last.text.text += value;
			return;
		}
		const text = output(node, mark) as DiffText;
		text.text = value;
		if (was) noteAttributes(text, was, node);
		last = { key, text };
		out.push(text);
	};
	for (const op of tokenOps(tokens(a), tokens(b), ctx.budget)) {
		const one = op.a;
		const two = op.b;
		const token = (two ?? one) as Token;
		if (token.word === null) {
			last = null;
			if (one && two) out.push(merge(one.node, two.node, ctx));
			else out.push(whole(token.node, two ? "added" : "removed"));
		} else if (one && two) {
			const differs = one.node.style !== two.node.style;
			word(
				differs ? "changed" : "same",
				token.word,
				two.node,
				differs ? one.node : undefined,
			);
		} else word(two ? "added" : "removed", token.word, token.node);
	}
	return out;
}

/** The two pages as one marked tree. Never throws. */
export function diffPages(
	before: unknown,
	after: unknown,
	options: DiffOptions = {},
): PageDiff {
	const ids = new Map<string, number>();
	const a = read(before, ids);
	const b = read(after, ids);
	const maxBlocks = options.maxBlocks ?? DEFAULTS.maxBlocks;
	const maxDepth = options.maxDepth ?? DEFAULTS.maxDepth;
	const maxNodes = options.maxNodes ?? DEFAULTS.maxNodes;
	const coarse = [a, b].some(
		(page) =>
			page.roots.length > maxBlocks ||
			page.depth > maxDepth ||
			page.nodes > maxNodes,
	);
	const ctx: Ctx = {
		budget: { left: options.work ?? DEFAULTS.work },
		summary: { added: 0, removed: 0, changed: 0 },
	};
	const content = blocks(a.roots, b.roots, ctx, !coarse);
	return { content, summary: ctx.summary, coarse };
}
