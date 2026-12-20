import { execFileSync } from "node:child_process";
import { describe, expect, test } from "vitest";
import { remoteCommand, shellQuote } from "./quote.js";

const HOSTILE = [
	"plain",
	"",
	"with space",
	"it's",
	"'",
	"''",
	"'; rm -rf / #",
	'say "hi"',
	"line1\nline2",
	"tab\there",
	"$(touch /tmp/pwned)",
	"`touch /tmp/pwned`",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: a hostile value
	"${HOME}",
	"$HOME",
	"a;b&c|d>e<f",
	"a && b || c",
	"\\",
	"\\'\\",
	"*?[a-z]~",
	"# not a comment",
	"unicode: äöü 日本語 🙂 ‮",
	"../../etc/passwd",
	"-rf",
	"--help",
	"-",
	"a".repeat(300),
	"x'".repeat(150),
];

// The shell that ssh gives the remote command is the login user's POSIX-ish shell; sh stands in for it.
const viaShell = (command: string) =>
	execFileSync("sh", ["-c", command], { encoding: "utf8" });

describe("shellQuote", () => {
	test.each(HOSTILE)(
		"round-trips %j through sh as one literal word",
		(value) => {
			expect(viaShell(`printf %s ${shellQuote(value)}`)).toBe(value);
		},
	);

	test("always wraps in single quotes", () => {
		expect(shellQuote("a b")).toBe("'a b'");
		expect(shellQuote("")).toBe("''");
		expect(shellQuote("it's")).toBe("'it'\\''s'");
	});

	test("rejects NUL", () => {
		expect(() => shellQuote("a\0b")).toThrow(/NUL/);
		expect(() => shellQuote("\0")).toThrow(/NUL/);
	});
});

describe("remoteCommand", () => {
	test("quotes every word, so none of them can start a second command", () => {
		const command = remoteCommand("tmux", "-L", "neo", ...HOSTILE);
		const words = viaShell(`printf '%s\\n' ${command}`).split("\n");
		// printf repeats its format for each word; HOSTILE has words with newlines, so compare as one string.
		expect(words.join("\n")).toBe(
			`${["tmux", "-L", "neo", ...HOSTILE].join("\n")}\n`,
		);
	});

	test("hostile words do not execute", () => {
		const out = viaShell(
			`${remoteCommand("printf", "%s", "$(echo pwned)", "`echo pwned`", "; echo pwned")}`,
		);
		expect(out).toBe("$(echo pwned)`echo pwned`; echo pwned");
	});

	test("rejects NUL in any word", () => {
		expect(() => remoteCommand("tmux", "a\0b")).toThrow(/NUL/);
	});
});
