// Which parts of the composer's text came in by paste or drop, followed through the edits. The server is told, so that
// Memory never takes them for words the owner typed. In doubt a part counts as pasted.

/** The composer's text and the parts of it nobody typed here, `[from, to)`. */
export interface Draft {
	value: string;
	ranges: [number, number][];
}

export const EMPTY_DRAFT: Draft = { value: "", ranges: [] };

/** More than this at once is no typing, whatever the browser calls it. */
const TYPED_MAX = 80;

/** Whether the browser's kind of change is a person typing. */
export const isTyping = (inputType: string | undefined): boolean =>
	!!inputType &&
	/^(?:insertText|insertCompositionText|insertLineBreak|insertParagraph|insertReplacementText|delete)/.test(
		inputType,
	);

/** The draft after its text became `value`. */
export function track(draft: Draft, value: string, typed: boolean): Draft {
	const before = draft.value;
	const most = Math.min(before.length, value.length);
	let head = 0;
	while (head < most && before[head] === value[head]) head++;
	let tail = 0;
	while (
		tail < most - head &&
		before[before.length - 1 - tail] === value[value.length - 1 - tail]
	)
		tail++;
	const oldEnd = before.length - tail;
	const newEnd = value.length - tail;
	const delta = value.length - before.length;
	const ranges: [number, number][] = [];
	for (const [from, to] of draft.ranges) {
		if (to <= head) ranges.push([from, to]);
		else if (from >= oldEnd) ranges.push([from + delta, to + delta]);
		else {
			// the change touches it: what came in there belongs to it
			const range: [number, number] = [
				Math.min(from, head),
				Math.max(to, oldEnd) + delta,
			];
			if (range[1] > range[0]) ranges.push(range);
		}
	}
	if (newEnd > head && (!typed || newEnd - head > TYPED_MAX))
		ranges.push([head, newEnd]);
	ranges.sort((a, b) => a[0] - b[0]);
	const joined: [number, number][] = [];
	for (const [from, to] of ranges) {
		const last = joined.at(-1);
		if (last && from <= last[1]) last[1] = Math.max(last[1], to);
		else joined.push([from, to]);
	}
	return { value, ranges: joined };
}

/** The pasted pieces of `sent`, which is the text as it goes out: a change since the last one seen counts as pasted. */
export function piecesOf(
	draft: Draft,
	sent: string,
): { at: number; text: string }[] {
	const last = draft.value === sent ? draft : track(draft, sent, false);
	return last.ranges
		.map(([from, to]) => ({ at: from, text: sent.slice(from, to) }))
		.filter((piece) => piece.text.trim() !== "");
}
