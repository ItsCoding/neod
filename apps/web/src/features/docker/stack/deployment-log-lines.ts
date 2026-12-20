/** What the Deployments log viewer needs to find and filter lines, as plain functions (no React). */

export type LineLevel = "info" | "warn" | "error";
/** The filter: everything, warnings and errors, errors only. */
export type LevelFilter = "all" | "warn" | "error";

// A job log is plain text: Compose, git and neo's own lines carry no level field. A level is read from the words of the
// line, on word boundaries (so "errorless" and "errored targets" are not errors). A command line (`$ docker compose ...`)
// is never a finding, whatever its flags are called. The words are few on purpose: a false alarm hides nothing (the
// filter only narrows what is drawn), a miss is covered by "All".
const ERROR_WORDS =
	/\b(error|fatal|panic|failed|failure|exception|denied|refused|unhealthy)\b/i;
const WARN_WORDS = /\b(warn|warning|warnings|deprecated|obsolete)\b/i;

export function levelOfLine(line: string): LineLevel {
	if (line.startsWith("$ ")) return "info";
	if (ERROR_WORDS.test(line)) return "error";
	if (WARN_WORDS.test(line)) return "warn";
	return "info";
}

export function passesLevel(level: LineLevel, filter: LevelFilter): boolean {
	if (filter === "all") return true;
	if (filter === "warn") return level !== "info";
	return level === "error";
}

/**
 * The indexes of the lines that contain `query` (plain text, case-insensitive). A blank query matches nothing. One pass,
 * `includes` on a lower-cased copy: no regular expression is built from the owner's text.
 */
export function findMatches(lines: readonly string[], query: string): number[] {
	if (query.trim() === "") return [];
	const needle = query.toLowerCase();
	const out: number[] = [];
	for (let i = 0; i < lines.length; i++)
		if ((lines[i] as string).toLowerCase().includes(needle)) out.push(i);
	return out;
}

/** The viewer's line height (px): the `.dkr-dl-b` rule says `11.5px / 19px`. Rows are exactly this tall. */
export const LINE_HEIGHT = 19;
/** The top padding of the log body (`.dkr-dl-b`), before the first row. */
export const BODY_PAD = 8;
/** Rows drawn above and below what is visible. */
export const OVERSCAN = 40;

/**
 * The slice of lines to draw: a fixed number of rows around the scroll position, so a log of a million lines costs the
 * same as one of a hundred. `tail` (following the newest line) draws the end whatever the scroll position says, which is
 * stale for a moment after new lines arrive. The result stays inside `[0, total]` however wrong `scrollTop` is.
 */
export function windowOf(o: {
	total: number;
	scrollTop: number;
	viewport: number;
	tail?: boolean;
}): { start: number; end: number } {
	const size =
		Math.ceil(Math.max(o.viewport, 0) / LINE_HEIGHT) + 1 + 2 * OVERSCAN;
	if (o.total <= size) return { start: 0, end: o.total };
	if (o.tail) return { start: o.total - size, end: o.total };
	const first = Math.floor((Math.max(o.scrollTop, 0) - BODY_PAD) / LINE_HEIGHT);
	const start = Math.min(Math.max(first - OVERSCAN, 0), o.total - size);
	return { start, end: start + size };
}
