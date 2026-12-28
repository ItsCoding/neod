import type { ToolResultView } from "@neo/shared";
import type { ViewFacts } from "./index.js";
import { linesOf, noted } from "./text.js";

type Command = Extract<ToolResultView, { kind: "command" }>;
type Status = Pick<Command, "exit" | "end">;

/** The sentence a command tool says about how the command ended. */
function statusOf(tool: string, line: string): Status | undefined {
	const code = /^Exit code:? (-?\d+|null)\b/.exec(line)?.[1];
	if (code !== undefined)
		return { exit: code === "null" ? null : Number(code), end: "exit" };
	if (line.startsWith("The command did not finish within"))
		// in a machine it goes on running; elsewhere it was ended
		return { end: tool === "machine_exec" ? "running" : "timeout" };
	if (line.startsWith("The command ended without an exit code."))
		return { exit: null, end: "exit" };
	if (/^The command was ended after \d+ s/.test(line))
		return { end: "timeout" };
	if (line.startsWith("The owner stopped the run")) return { end: "stopped" };
	if (line.startsWith("The command printed far too much"))
		return { end: "flooded" };
	return undefined;
}

const STDOUT = /^stdout(?: \(cut at [^)]*\))?:( \(empty\))?$/;
const STDERR = /^stderr(?: \(cut at [^)]*\))?:( \(empty\))?$/;
const AFTER = /^The output was cut at \d+ bytes per stream\.$/;

export function commandView(
	tool: string,
	text: string,
	facts: ViewFacts,
): ToolResultView | undefined {
	const lines = linesOf(text);
	const at = lines.findIndex((line) => statusOf(tool, line) !== undefined);
	if (at < 0) return undefined;
	const notes = lines.slice(0, at);
	const status = statusOf(tool, lines[at] as string) as Status;
	let rest = lines.slice(at + 1);
	// the rest of a sentence that ran out of time is what the command wrote to stderr until then
	if (status.end === "running") notes.push(lines[at] as string);
	let out: string[] = [];
	let err: string[] = [];
	if (tool === "host_shell") {
		while (
			rest[0]?.startsWith("It could not be confirmed") ||
			rest[0]?.startsWith("[output cut:")
		)
			notes.push(rest.shift() as string);
		out = rest.length === 1 && rest[0] === "(no output)" ? [] : rest;
	} else {
		if (AFTER.test(rest.at(-1) ?? "")) {
			notes.push(rest.at(-1) as string);
			rest = rest.slice(0, -1);
		}
		const first = rest.findIndex((line) => STDOUT.test(line));
		// the last such line: a command may print the word itself
		const second = rest.findLastIndex((line) => STDERR.test(line));
		if (first >= 0 && second > first) {
			out = rest.slice(first + 1, second);
			// a stream that ends its last line leaves an empty one before the next label
			if (out.at(-1) === "") out.pop();
			err = rest.slice(second + 1);
		} else err = rest;
	}
	return {
		kind: "command",
		...(facts.command && {
			command: facts.command.command,
			...(facts.command.on !== undefined && { on: facts.command.on }),
		}),
		...status,
		out,
		err,
		...noted(notes),
	};
}
