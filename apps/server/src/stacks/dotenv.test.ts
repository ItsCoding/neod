import { describe, expect, test } from "vitest";
import { parseDotenv } from "./dotenv.js";

describe("parseDotenv", () => {
	test("export prefix, comments, blank lines and plain values", () => {
		const r = parseDotenv(
			[
				"# a comment",
				"",
				"export X=1",
				"Y = two words # trailing",
				"Z=",
				"   W=3   ",
			].join("\n"),
		);
		expect(r.skipped).toEqual([]);
		expect(r.entries).toEqual([
			{ key: "X", value: "1" },
			{ key: "Y", value: "two words" },
			{ key: "Z", value: "" },
			{ key: "W", value: "3" },
		]);
	});

	test("single quotes are literal, double quotes undo their escapes", () => {
		const r = parseDotenv(
			[
				"A='$HOME and \\n stay'",
				'B="tab\\there \\"q\\" \\\\ \\$X"',
				'C="line1\\nline2"',
				"D='it has # hash'",
			].join("\n"),
		);
		expect(r.entries).toEqual([
			{ key: "A", value: "$HOME and \\n stay" },
			{ key: "B", value: 'tab\there "q" \\ $X' },
			{ key: "C", value: "line1\nline2" },
			{ key: "D", value: "it has # hash" },
		]);
	});

	test("$$ is one dollar outside single quotes", () => {
		const r = parseDotenv(
			["A=a$$b", 'B="a$$b"', "C='a$$b'", 'D="\\$$"'].join("\n"),
		);
		expect(r.entries.map((e) => e.value)).toEqual(["a$b", "a$b", "a$$b", "$$"]);
	});

	test("a quoted value may run over several lines", () => {
		const r = parseDotenv("KEY=\"first\nsecond\"\nNEXT=1\nPEM='a\nb'\n");
		expect(r.entries).toEqual([
			{ key: "KEY", value: "first\nsecond" },
			{ key: "NEXT", value: "1" },
			{ key: "PEM", value: "a\nb" },
		]);
	});

	test("a broken line is skipped with its number and the rest still counts", () => {
		const r = parseDotenv(
			[
				"OK=1",
				"no equals sign",
				"1BAD=x",
				'OPEN="never closed',
				"AFTER=2",
			].join("\n"),
		);
		// An unclosed quote looks to the end of the text for its partner; finding none, only its own line is lost.
		expect(r.entries.map((e) => e.key)).toEqual(["OK", "AFTER"]);
		expect(r.skipped.map((s) => s.line)).toEqual([2, 3, 4]);
		expect(r.skipped[0]?.reason).toMatch(/KEY=value/);
		expect(r.skipped[1]?.reason).toMatch(/not a valid variable name/);
		expect(r.skipped[2]?.reason).toMatch(/not closed/);
	});

	test("text after a closing quote is refused", () => {
		const r = parseDotenv('A="x" junk\nB=2');
		expect(r.entries.map((e) => e.key)).toEqual(["B"]);
		expect(r.skipped[0]).toMatchObject({ line: 1 });
	});

	test("CRLF files and a byte order mark are read", () => {
		const r = parseDotenv("\uFEFFA=1\r\nB=2\r\n");
		expect(r.entries).toEqual([
			{ key: "A", value: "1" },
			{ key: "B", value: "2" },
		]);
	});

	test("a value over 32 KiB is skipped", () => {
		const r = parseDotenv(`BIG=${"x".repeat(40_000)}\nOK=1`);
		expect(r.entries.map((e) => e.key)).toEqual(["OK"]);
		expect(r.skipped).toHaveLength(1);
	});
});
