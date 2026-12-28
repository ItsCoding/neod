import type { ToolResultView } from "@neo/shared";
import { compared, type Line } from "./diff.js";
import type { ViewFacts } from "./index.js";
import { maskBoth } from "./mask.js";
import { spoken } from "./spoken.js";

/** The most one side may hold for its lines to be shown: above it only the counts are said. */
const SHOWN_CHARS = 256 * 1024;
const TOO_LARGE = "The file is too large to show the changed lines.";
const TOO_SECRET = "Too much of the file is secret to show the changed lines.";
const TOO_MANY = "Too many changes to show.";
const ENDS_ONLY = "Only the line ends changed.";
const HIDDEN_ONLY = "Only hidden values changed.";

/** A text without what only ends its lines. */
function bare(text: string): string {
	return text.replaceAll("\r\n", "\n").replace(/\n$/, "");
}

/** The lines of a text as they are compared: a carriage return is part of its line here. */
function split(text: string): string[] {
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

/**
 * How many lines came and how many went. Line by line where that can be worked out; else by what the lines say, and
 * where they only stand elsewhere, by how many stand elsewhere.
 */
function counts(
	before: string[],
	after: string[],
	lines: Line[] | null = compared(before, after),
) {
	if (lines) {
		let added = 0;
		let removed = 0;
		for (const line of lines) {
			if (line.type === "add") added++;
			else if (line.type === "del") removed++;
		}
		return { added, removed };
	}
	const left = new Map<string, number>();
	for (const line of before) left.set(line, (left.get(line) ?? 0) + 1);
	let added = 0;
	let kept = 0;
	for (const line of after) {
		const n = left.get(line) ?? 0;
		if (n > 0) {
			left.set(line, n - 1);
			kept++;
		} else added++;
	}
	const removed = before.length - kept;
	if (added > 0 || removed > 0) return { added, removed };
	const moved = after.filter((line, i) => line !== before[i]).length;
	return { added: moved, removed: moved };
}

/** How many lines that stay are shown around a change. */
const AROUND = 3;

export function changeView(
	text: string,
	facts: ViewFacts,
): ToolResultView | undefined {
	if (!facts.change) return undefined;
	const { path, before, after, hide, refs, ...said } = facts.change;
	const view = (
		found: { added: number; removed: number; lines: Line[] },
		note?: string,
	): ToolResultView => ({
		kind: "change",
		path,
		added: found.added,
		removed: found.removed,
		...(refs && { refs }),
		lines: found.lines,
		...spoken(text, said, note ? [note] : []),
	});
	const old = split(before);
	const next = split(after);
	const without = (note: string, lines?: Line[] | null) =>
		view({ ...counts(old, next, lines), lines: [] }, note);
	if (before.length > SHOWN_CHARS || after.length > SHOWN_CHARS)
		return without(TOO_LARGE);
	const masked = maskBoth(before, after, hide);
	if (!masked) return without(TOO_SECRET);
	// the lines shown are the masked ones, the numbers are those of the texts as they are:
	// two lines that a mask makes alike are still one gone and one come
	const all = compared(split(masked.before), split(masked.after));
	const raw = compared(old, next);
	if (!all || !raw) return without(TOO_MANY, raw);
	const near = new Uint8Array(all.length);
	let shown = false;
	for (const [i, line] of all.entries()) {
		if (line.type === "ctx") continue;
		shown = true;
		near.fill(1, Math.max(0, i - AROUND), i + AROUND + 1);
	}
	const { added, removed } = counts(old, next, raw);
	const endsOnly = before !== after && bare(before) === bare(after);
	const note = endsOnly
		? ENDS_ONLY
		: !shown && added + removed > 0
			? HIDDEN_ONLY
			: undefined;
	const lines = all
		.filter((_, i) => near[i])
		.map((line) => ({ ...line, text: line.text.replace(/\r$/, "") }));
	return view({ added, removed, lines }, note);
}
