// What goes and what comes between two texts, line by line (Myers' algorithm). Its cost grows with the number of lines
// that differ, not with the length of the texts, so two edits far apart in a long file are two edits.
import type { ToolResultView } from "@neo/shared";

export type Line = Extract<ToolResultView, { kind: "change" }>["lines"][number];

/** The most lines that may differ for them to be worked out one by one. */
const MOST = 2000;
/** The most lines compared on the way: a text of one line said over and over costs far more than it is long. */
const WORK = 10_000_000;

/**
 * The steps from `a` to `b`, as pairs of where they go from and to: a path of Myers' algorithm, or null where the two
 * differ in more than `MOST` lines.
 */
function path(a: string[], b: string[]): [number, number][] | null {
	const n = a.length;
	const m = b.length;
	const max = Math.min(n + m, MOST);
	const offset = max + 1;
	const reach = new Int32Array(2 * max + 3);
	const trace: Int32Array[] = [];
	let work = 0;
	/** Whether the path to diagonal `k` of step `d` comes by taking a line of `b`. */
	const down = (v: Int32Array, at: number, k: number, d: number) =>
		k === -d || (k !== d && (v[at - 1] as number) < (v[at + 1] as number));
	for (let d = 0; d <= max; d++) {
		trace.push(reach.slice(offset - d - 1, offset + d + 2));
		for (let k = -d; k <= d; k += 2) {
			let x = down(reach, offset + k, k, d)
				? (reach[offset + k + 1] as number)
				: (reach[offset + k - 1] as number) + 1;
			let y = x - k;
			while (x < n && y < m && a[x] === b[y]) {
				x++;
				y++;
				work++;
			}
			if (work > WORK) return null;
			reach[offset + k] = x;
			if (x < n || y < m) continue;
			const steps: [number, number][] = [[n, m]];
			for (let back = d; back > 0; back--) {
				const v = trace[back] as Int32Array;
				const here = x - y;
				const from = down(v, here + back + 1, here, back) ? here + 1 : here - 1;
				x = v[from + back + 1] as number;
				y = x - from;
				steps.push([x, y]);
			}
			steps.push([0, 0]);
			return steps.reverse();
		}
	}
	return null;
}

/** Every line of both texts in order, as staying, going or coming; null where too much differs to tell which. */
export function compared(a: string[], b: string[]): Line[] | null {
	const out: Line[] = [];
	const ctx = (i: number, j: number) =>
		out.push({ type: "ctx", no: j + 1, text: a[i] as string });
	let from = 0;
	while (from < a.length && from < b.length && a[from] === b[from]) from++;
	let end = 0;
	while (
		end < a.length - from &&
		end < b.length - from &&
		a[a.length - 1 - end] === b[b.length - 1 - end]
	)
		end++;
	for (let i = 0; i < from; i++) ctx(i, i);
	const n = a.length - end - from;
	const m = b.length - end - from;
	// the lines that went and came between two lines that stay, the gone ones first
	let gone: Line[] = [];
	let come: Line[] = [];
	const flush = () => {
		for (const line of gone) out.push(line);
		for (const line of come) out.push(line);
		gone = [];
		come = [];
	};
	const del = (i: number) =>
		gone.push({ type: "del", no: i + 1, text: a[i] as string });
	const add = (j: number) =>
		come.push({ type: "add", no: j + 1, text: b[j] as string });
	if (n === 0 || m === 0) {
		for (let i = 0; i < n; i++) del(from + i);
		for (let j = 0; j < m; j++) add(from + j);
	} else {
		const steps = path(a.slice(from, from + n), b.slice(from, from + m));
		if (!steps) return null;
		for (let s = 1; s < steps.length; s++) {
			let [x, y] = steps[s - 1] as [number, number];
			const [toX, toY] = steps[s] as [number, number];
			// one line goes or comes, then the lines that stay; the first stretch has only those
			if (s > 1) {
				if (toX - x > toY - y) del(from + x++);
				else add(from + y++);
			}
			if (x < toX) flush();
			while (x < toX) ctx(from + x++, from + y++);
		}
	}
	flush();
	for (let i = 0; i < end; i++) ctx(a.length - end + i, b.length - end + i);
	return out;
}
