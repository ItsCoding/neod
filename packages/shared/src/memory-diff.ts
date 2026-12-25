// What changes between two texts, as the owner is shown it before a file of "Agent files" is written: in the terminal by the
// Claude Code plugin and on the Assistant's card. Every changed line is in it, a moved one as removed and added, and what a
// line holds that the eye would not catch is made visible.
//
// This file imports nothing on purpose: it is copied as it is into the Claude Code mod.

export interface ShownChange {
	/**
	 * "- " removed, "+ " added, "  " the line that stays above a change, to say where it is. A long line goes on in further
	 * entries that start with the same sign and "…".
	 */
	lines: string[];
	/** Lines of the texts, not entries of `lines`. */
	added: number;
	removed: number;
	/** What became of the line break at the very end, which no line shows. */
	end: "same" | "break-added" | "break-gone";
}

type Sign = " " | "+" | "-";
type Op = [Sign, string];

/** The largest table of two middles that is worked out line by line. */
const TABLE = 4_000_000;
const MORE = "\u2026";

// controls, format and direction marks, fillers and the like, and spaces that are not the space
const UNSEEN =
	/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u00a0\u1680\u2000-\u200a\u202f\u205f\u2800\u3000]/gu;
/** Inside an emoji the joiner and the variation selector say how it looks; they hide nothing there. */
const IN_EMOJI =
	/(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}])\ufe0f|(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}]|\ufe0f)\u200d(?=\p{Extended_Pictographic})/uy;

// not "<U+…>": Claude Code writes that itself, and escapes the "<" of a text that looks like it
const code = (char: string) =>
	`\u27e8U+${(char.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, "0")}\u27e9`;

export function visibleText(line: string): string {
	return line
		.replace(UNSEEN, (char, at: number) => {
			if (char === "\t") return char;
			IN_EMOJI.lastIndex = at;
			return IN_EMOJI.test(line) ? char : code(char);
		})
		.replace(/[ \t]+$/, (end) => "\u00b7".repeat(end.length));
}

/** The longest run of lines that stand once in each text, in the same order in both: where a large change can be cut. */
function anchors(a: string[], b: string[]): [number, number][] {
	const once = (of: string[]) => {
		const at = new Map<string, number>();
		for (const [i, line] of of.entries()) at.set(line, at.has(line) ? -1 : i);
		return at;
	};
	const inB = once(b);
	const pairs: [number, number][] = [];
	for (const [line, i] of once(a)) {
		const j = inB.get(line) ?? -1;
		if (i >= 0 && j >= 0) pairs.push([i, j]);
	}
	pairs.sort((x, y) => x[0] - y[0]);
	// the longest rising run of the places in the second text
	const ends: number[] = [];
	const before: number[] = [];
	for (const [k, [, j]] of pairs.entries()) {
		let low = 0;
		let high = ends.length;
		while (low < high) {
			const mid = (low + high) >> 1;
			if ((pairs[ends[mid] as number] as [number, number])[1] < j)
				low = mid + 1;
			else high = mid;
		}
		before[k] = low > 0 ? (ends[low - 1] as number) : -1;
		ends[low] = k;
	}
	const run: [number, number][] = [];
	for (let k = ends[ends.length - 1] ?? -1; k >= 0; k = before[k] as number)
		run.push(pairs[k] as [number, number]);
	return run.reverse();
}

function table(a: string[], b: string[], ops: Op[]): void {
	const wide = b.length + 1;
	const common = new Int32Array((a.length + 1) * wide);
	const at = (i: number, j: number) => common[i * wide + j] as number;
	for (let i = a.length - 1; i >= 0; i--)
		for (let j = b.length - 1; j >= 0; j--)
			common[i * wide + j] =
				a[i] === b[j]
					? at(i + 1, j + 1) + 1
					: Math.max(at(i + 1, j), at(i, j + 1));
	let i = 0;
	let j = 0;
	while (i < a.length || j < b.length) {
		if (i < a.length && j < b.length && a[i] === b[j]) {
			ops.push([" ", a[i] as string]);
			i++;
			j++;
		} else if (i < a.length && (j >= b.length || at(i + 1, j) >= at(i, j + 1)))
			ops.push(["-", a[i++] as string]);
		else ops.push(["+", b[j++] as string]);
	}
}

function compare(a: string[], b: string[], ops: Op[]): void {
	let from = 0;
	while (from < a.length && from < b.length && a[from] === b[from]) from++;
	let end = 0;
	while (
		end < a.length - from &&
		end < b.length - from &&
		a[a.length - 1 - end] === b[b.length - 1 - end]
	)
		end++;
	for (let i = 0; i < from; i++) ops.push([" ", a[i] as string]);
	const x = a.slice(from, a.length - end);
	const y = b.slice(from, b.length - end);
	if (x.length * y.length <= TABLE) table(x, y, ops);
	else {
		const cuts = anchors(x, y);
		if (cuts.length === 0) {
			for (const line of x) ops.push(["-", line]);
			for (const line of y) ops.push(["+", line]);
		} else {
			let [i, j] = [0, 0];
			for (const [p, q] of cuts) {
				compare(x.slice(i, p), y.slice(j, q), ops);
				ops.push([" ", x[p] as string]);
				[i, j] = [p + 1, q + 1];
			}
			compare(x.slice(i), y.slice(j), ops);
		}
	}
	for (let i = a.length - end; i < a.length; i++)
		ops.push([" ", a[i] as string]);
}

const split = (text: string) =>
	text === "" ? [] : text.replace(/\n$/, "").split("\n");
const windows = (lines: string[]) =>
	lines.length > 0 && lines.every((line) => line.endsWith("\r"));

/** A line as entries of at most `wrap` characters each. */
function entries(sign: Sign, line: string, wrap: number): string[] {
	const chars = Array.from(visibleText(line));
	const out = [`${sign} ${chars.slice(0, wrap).join("")}`];
	for (let i = wrap; i < chars.length; i += wrap)
		out.push(`${sign}${MORE}${chars.slice(i, i + wrap).join("")}`);
	return out;
}

/** The change from `was` to `is`. A new file is a change from the empty text. */
export function shownChange(was: string, is: string, wrap = 200): ShownChange {
	let a = split(was);
	let b = split(is);
	// where both end their lines the Windows way, that is how a line ends and no part of it
	if ((windows(a) || was === "") && (windows(b) || is === "")) {
		a = a.map((line) => line.replace(/\r$/, ""));
		b = b.map((line) => line.replace(/\r$/, ""));
	}
	const ops: Op[] = [];
	compare(a, b, ops);
	const lines: string[] = [];
	let added = 0;
	let removed = 0;
	for (const [i, [sign, line]] of ops.entries()) {
		if (sign === " ") continue;
		const above = ops[i - 1];
		if (above?.[0] === " ") {
			const [first = "", more] = entries(" ", above[1], wrap);
			lines.push(more === undefined ? first : `${first}${MORE}`);
		}
		if (sign === "+") added++;
		else removed++;
		for (const entry of entries(sign, line, wrap)) lines.push(entry);
	}
	const broke = was.endsWith("\n");
	const breaks = is.endsWith("\n");
	const end =
		was === "" || is === "" || broke === breaks
			? "same"
			: breaks
				? "break-added"
				: "break-gone";
	return { lines, added, removed, end };
}
