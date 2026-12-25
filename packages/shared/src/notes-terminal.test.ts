import { describe, expect, it } from "vitest";
import { TERMINAL_TEXT_MAX, terminalLines } from "./notes-terminal.js";

const lines = (code: string) => {
	const made = terminalLines(code);
	if ("refused" in made) throw new Error(made.refused);
	return made.lines;
};

describe("what of a code block may stand at a prompt", () => {
	it("is one line as it is", () => {
		expect(lines("docker compose logs --tail 50 database")).toEqual([
			"docker compose logs --tail 50 database",
		]);
		expect(lines("  ls -l  \n\n")).toEqual(["ls -l"]);
	});

	it("is one line per command, without blank lines and comments", () => {
		expect(lines("# look\napt update\r\n\napt upgrade\rreboot")).toEqual([
			"apt update",
			"apt upgrade",
			"reboot",
		]);
		expect(lines("a\u2028b\u2029c")).toEqual(["a", "b", "c"]);
	});

	it("joins lines that end with a backslash, as the shell does", () => {
		expect(lines("docker run \\\n  --rm \\\n  alpine")).toEqual([
			"docker run   --rm   alpine",
		]);
		// two backslashes are one literal backslash, not a continuation
		expect(lines("echo a\\\\\necho b")).toEqual(["echo a\\\\", "echo b"]);
		expect(lines("ls \\")).toEqual(["ls"]);
	});

	it("turns a tab into a space, so nothing is completed", () => {
		expect(lines("ls\t-l")).toEqual(["ls -l"]);
	});

	it("refuses every control character", () => {
		const controls = [
			...Array.from({ length: 32 }, (_, i) => i).filter(
				(i) => ![9, 10, 13].includes(i),
			),
			...Array.from({ length: 33 }, (_, i) => 0x7f + i),
		];
		for (const code of controls) {
			const made = terminalLines(`echo ${String.fromCharCode(code)}x`);
			expect("refused" in made, `U+${code.toString(16)}`).toBe(true);
		}
	});

	it("refuses escape sequences, the end of a bracketed paste among them", () => {
		for (const text of [
			"ls\u001b[201~\nreboot",
			"ls\u001b\r",
			"ls\u009b201~",
			"ls\u0003reboot",
		])
			expect("refused" in terminalLines(text), JSON.stringify(text)).toBe(true);
	});

	it("refuses characters that hide or reorder what is there", () => {
		for (const hidden of ["\u202e", "\u2066", "\u200b", "\u200f", "\ufeff"])
			expect("refused" in terminalLines(`echo ${hidden}a`)).toBe(true);
		// joiners belong to emoji and to some scripts
		expect(lines("echo 👨\u200d👩")).toEqual(["echo 👨\u200d👩"]);
	});

	it("never gives a line with a line break or a control character", () => {
		const alphabet = [
			"a",
			" ",
			"\\",
			"#",
			"\n",
			"\r",
			"\t",
			"\u2028",
			"\u001b",
			"\u0085",
			"~",
			";",
		];
		let seed = 7;
		const next = (n: number) => {
			seed = (seed * 48271) % 2147483647;
			return seed % n;
		};
		for (let round = 0; round < 5000; round++) {
			const code = Array.from(
				{ length: next(24) },
				() => alphabet[next(alphabet.length)],
			).join("");
			const made = terminalLines(code);
			if ("refused" in made) continue;
			for (const line of made.lines)
				expect(line).not.toMatch(/[\p{Cc}\u2028\u2029]/u);
		}
	});

	it("refuses nothing to type and a line that is too long", () => {
		expect("refused" in terminalLines("\n# only a comment\n")).toBe(true);
		expect("refused" in terminalLines("x".repeat(TERMINAL_TEXT_MAX + 1))).toBe(
			true,
		);
		expect(lines("x".repeat(TERMINAL_TEXT_MAX))).toHaveLength(1);
	});
});

describe("what is shown is what is typed", () => {
	it("keeps the space behind a backslash, so the line stays the same line", () => {
		expect(lines("ls \\ ")).toEqual(["ls \\ "]);
		expect(lines("ls \\ ")[0]).toBe(lines(lines("ls \\ ")[0] as string)[0]);
		expect(lines("echo a\\\t")).toEqual(["echo a\\ "]);
	});

	it("gives only lines that read the same again", () => {
		const alphabet = ["a", " ", "\\", "#", "\n", "\t", ";"];
		let seed = 11;
		const next = (n: number) => {
			seed = (seed * 48271) % 2147483647;
			return seed % n;
		};
		for (let round = 0; round < 5000; round++) {
			const code = Array.from(
				{ length: next(16) },
				() => alphabet[next(alphabet.length)],
			).join("");
			const made = terminalLines(code);
			if ("refused" in made) continue;
			for (const line of made.lines)
				expect(lines(line), JSON.stringify(code)).toEqual([line]);
		}
	});

	it("refuses characters that look like nothing", () => {
		for (const blank of ["\u3164", "\uffa0", "\u2800", "\u034f", "\u115f"])
			expect("refused" in terminalLines(`echo ${blank}a`)).toBe(true);
	});
});
