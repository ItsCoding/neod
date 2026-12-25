import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	MEMORY_TOLD_MAX,
	type MemoryNote,
	type MemoryRunningSummary,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import { toldAfter } from "./summary.js";

// What a computer gives Claude after a compaction is built twice: by the plugin from its own copy (`sessionBlock`) and by
// neod for the owner's screen (`toldAfter`). This goes red when their words differ.

const read = (path: string) =>
	readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
const plugin = read("../claude-view/mod/hooks/memory/notes.ts");
const server = read("./summary.ts");

const between = (source: string, from: string, to: string) => {
	const start = source.indexOf(from);
	const end = source.indexOf(to, start + from.length);
	expect(start, from).toBeGreaterThan(-1);
	expect(end, to).toBeGreaterThan(start);
	return source.slice(start + from.length, end);
};

/** The quoted lines of the plugin's block, in their order; the heading is handed to it. */
const pluginWords = () => [
	...between(
		between(plugin, "function sessionBlock(", "\n}\n"),
		"fencedMemory(tag, project, [",
		"]);",
	).matchAll(/"([^"]+)"/g),
];

const from = {
	id: "n",
	project: "p",
	session: "s",
	device: "d",
	by: "computer" as const,
	at: 1_800_000_000_000,
};
const summary: MemoryRunningSummary = {
	...from,
	asked: "Why the total is wrong",
	done: "",
	learned: "",
	next: "",
};
const note: MemoryNote = {
	...from,
	kind: "found",
	title: "The sum is rounded twice",
	text: "It happens in the total.",
	files: [],
	first: null,
	last: null,
	agent: "a",
};

describe("the words after a compaction", () => {
	const lines = toldAfter({ summary, notes: [note] }, "p", "tag", 8_000).split(
		"\n",
	);
	// without the fence: its first line, its notice and its end
	const block = lines.slice(2, -1);

	test("neod shows the fixed lines the plugin gives, in the same order", () => {
		const fixed = block.filter(
			(line) => !line.includes("Noted on ") || line.startsWith("Notes were "),
		);
		expect(fixed).toEqual([
			"This session, before the conversation was compacted.",
			...pluginWords().map(([, words]) => words),
		]);
		expect(plugin).toContain(
			'"This session, before the conversation was compacted."',
		);
	});

	test("a note's line is put together the same way", () => {
		expect(block.find((line) => line.startsWith("- "))).toMatch(
			/^- Noted on .+, found: The sum is rounded twice \(helper agent\) — It happens in the total\.$/,
		);
		for (const piece of [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: the source text of both is compared
			'`- ${line}${note.agent ? " (helper agent)" : ""}${text}`',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: the source text of both is compared
			"` — ${note.text}`",
		]) {
			expect(plugin).toContain(piece);
			expect(server).toContain(piece);
		}
	});

	test("as many notes with their text, within as much room", () => {
		expect(plugin).toContain("const TEXTS = 10;");
		expect(server).toContain("const TEXTS_AFTER = 10;");
		expect(plugin).toContain("const TOLD_MAX = 8_000;");
		// the screen's room is the same number
		expect(MEMORY_TOLD_MAX).toBe(8_000);
		expect(read("./facts/app.ts")).toContain(
			"MEMORY_TOLD_MAX - own.length - 1",
		);
	});
});
