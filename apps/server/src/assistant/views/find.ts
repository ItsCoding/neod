import { NoteId, type ToolResultView } from "@neo/shared";
import { linesOf, noted, unfenced } from "./text.js";

type Hit = Extract<ToolResultView, { kind: "find" }>["hits"][number];

/** A line of `files_grep`: `path:line: text` is a hit, `path-line- text` a line around it. */
function grepLine(line: string): Hit | undefined {
	const hit = /^(.+?):(\d+): (.*)$/s.exec(line);
	const around = /^(.+?)-(\d+)- (.*)$/s.exec(line);
	// whichever mark comes first is the one the tool wrote; the text after it may hold either
	const first =
		hit && around
			? (hit[1] as string).length < (around[1] as string).length
				? hit
				: around
			: (hit ?? around);
	if (!first) return undefined;
	return {
		file: first[1] as string,
		line: Number(first[2]),
		text: first[3] as string,
		...(first === around && { around: true }),
	};
}

/**
 * A line of `notes_search`: `id kind "title" [tags] in folder`. The id is neod's own, first on the line, and the search
 * lists only notes this chat may open; the page builds its link from it.
 */
function noteLine(line: string): Hit | undefined {
	const found = /^(\S+) (?:page|folder) "(.*)"(?: \[.*?\])?(?: in (.*))?$/.exec(
		line,
	);
	if (!found) return undefined;
	const id = NoteId.safeParse(found[1]);
	return {
		file: found[2] as string,
		text: found[3] ?? "",
		...(id.success && { id: id.data }),
	};
}

/** A fact, a note or a page line of `memory_search`; the headings are not hits. */
function memoryLine(line: string): Hit | undefined {
	return /:$|^No fact matches\.$/.test(line) ? undefined : { text: line };
}

export function findView(tool: string, text: string): ToolResultView {
	const lines = tool === "memory_search" ? unfenced(text) : linesOf(text);
	const of =
		tool === "files_grep"
			? grepLine
			: tool === "notes_search"
				? noteLine
				: memoryLine;
	const hits: Hit[] = [];
	const notes: string[] = [];
	for (const line of lines) {
		if (tool === "files_grep" && line === "--") continue;
		const hit = of(line);
		if (hit) hits.push(hit);
		else notes.push(line);
	}
	return { kind: "find", hits, ...noted(notes) };
}
