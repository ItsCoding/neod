import type { ToolResultView } from "@neo/shared";
import { linesOf, marked, noted, unfenced } from "./text.js";

type Read = Extract<ToolResultView, { kind: "read" }>;

const read = (lines: Read["lines"], notes: string[], path?: string): Read => ({
	kind: "read",
	...(path !== undefined && { path }),
	lines,
	...noted(notes),
});

const plain = (lines: string[]) => lines.map((text) => ({ text }));

/** `files_read`: a head line, the lines with their numbers, and where to go on. */
function numbered(text: string): Read {
	const notes: string[] = [];
	const lines: Read["lines"] = [];
	for (const line of linesOf(text)) {
		// `s`: a line may hold U+2028, which is a line break to a pattern but not to a file
		const found = /^(\d+)\t(.*)$/s.exec(line);
		if (found) lines.push({ no: Number(found[1]), text: found[2] as string });
		else notes.push(line);
	}
	let path: string | undefined;
	for (const note of notes) {
		path ??= /^.*?: (.+) \((?:\d+ lines?|lines \d+-\d+ of \d+)\)$/.exec(
			note,
		)?.[1];
	}
	return read(lines, notes, path);
}

/** `notes_read` of a page: its title, its tags, an empty line, its text. */
function page(text: string): Read {
	const lines = linesOf(text);
	const title = /^Page \S+ "(.*)"$/.exec(lines[0] ?? "")?.[1];
	const blank = lines.indexOf("");
	if (title === undefined || blank < 0) return read(plain(lines), []);
	const body = lines.slice(blank + 1);
	const notes = lines.slice(0, blank);
	if (body.at(-1) === "(the page is longer; the rest is not shown)") {
		notes.push(body.pop() as string);
		if (body.at(-1) === "") body.pop();
	}
	return read(plain(body), notes, title);
}

export function readView(tool: string, text: string): ToolResultView {
	if (tool === "files_read") return numbered(text);
	if (tool === "notes_read") return page(text);
	if (tool === "agent_files_read") {
		const found = marked(text, "agent-file");
		return found
			? read(plain(found.inside), found.around)
			: read([], linesOf(text));
	}
	if (tool === "memory_page_read") return read(plain(unfenced(text)), []);
	if (text === "(the file is empty)") return read([], [text]);
	return read(plain(linesOf(text)), []);
}
