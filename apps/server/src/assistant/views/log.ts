import type { ToolResultView } from "@neo/shared";
import { linesOf, noted } from "./text.js";

/** The line that stands over the lines of a container's or a stack's log (`formatLogs`). */
const HEAD = /^(\d+ lines:|The newest \d+ of \d+ lines .*:)$/;

/** The head that only counts: the page counts the lines itself. */
const COUNT = /^\d+ lines:$/;

export function logView(tool: string, text: string): ToolResultView {
	const lines = linesOf(text);
	if (lines.length === 1 && lines[0] === "No log lines.")
		return { kind: "log", notes: lines, lines: [] };
	const head =
		tool === "machine_logs" ? -1 : lines.findIndex((line) => HEAD.test(line));
	return {
		kind: "log",
		...noted(lines.slice(0, head + 1).filter((line) => !COUNT.test(line))),
		lines: lines.slice(head + 1),
	};
}
