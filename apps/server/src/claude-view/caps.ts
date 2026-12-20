// How much of a record the parser keeps. The view keeps little (everything crosses a websocket frame and a phone's memory); an
// on-demand read of one item parses its line again with the generous caps of full.ts. Constants only, so that both parse.ts and
// project.ts can import them without importing each other.

/** Characters kept of one text field in an event; the full text stays in the transcript (fetch on demand). */
export const MAX_TEXT = 20_000;
/** Characters kept of one tool result. */
export const MAX_RESULT = 8_000;
/** Characters of string content kept over the whole input of one tool call. */
export const MAX_INPUT_CHARS = 40_000;
/** Lines of a structured patch the view keeps over all hunks. */
export const VIEW_PATCH_LINES = 400;
/** Characters of one line of a patch the view keeps. */
export const VIEW_PATCH_LINE_CHARS = 500;

export interface ParseCaps {
	/** Characters of one text field (a message, a thinking block, a command's output). */
	text: number;
	/** Characters of a tool result's text, and of a Bash projection's stdout and stderr. */
	result: number;
	/** Characters of string content over the whole input of one tool call. */
	input: number;
	/** Lines of a structured patch over all hunks. */
	patchLines: number;
	/** Characters of one patch line; the view's own when absent. */
	patchLineChars?: number;
}

/** What the view (snapshots, patches, history pages) keeps. */
export const VIEW_CAPS: ParseCaps = {
	text: MAX_TEXT,
	result: MAX_RESULT,
	input: MAX_INPUT_CHARS,
	patchLines: VIEW_PATCH_LINES,
};
