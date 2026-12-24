import { describe, expect, it } from "vitest";
import { type Chain, readShell, type Word } from "./memory-shell.js";

/** A word written out: text as it is, a pattern's signs in `‹›`, everything the shell fills in as `{…}`. */
const word = (parts: Word): string =>
	parts
		.map((part) => {
			switch (part.is) {
				case "text":
					return part.text;
				case "glob":
					return `‹${part.text}›`;
				case "variable":
					return `{${part.name}}`;
				case "output":
					return `{$(${show(part.of)})}`;
				default:
					return `{${part.is}}`;
			}
		})
		.join("");
const show = (chains: Chain[]): string =>
	chains
		.map((chain) =>
			chain
				.map(
					({ commands, then }) =>
						commands
							.map((command): string => {
								const to = command.redirects
									.map((r) => ` ${r.sign}(${word(r.word)})`)
									.join("");
								switch (command.is) {
									case "simple":
										return (
											[
												...command.sets.map(
													(s) => `${s.name}:=${word(s.value)}`,
												),
												...command.words.map((w) => `[${word(w)}]`),
											].join("") + to
										);
									case "group":
										return `(${show(command.body)})${to}`;
									case "for":
										return `for ${command.name} in ${command.words.map((w) => `[${word(w)}]`).join("")} (${show(command.body)})${to}`;
									case "either":
										return `either ${command.parts.map((p) => `(${show(p)})`).join("")}${to}`;
									case "test":
										return `test ${command.words.map((w) => `[${word(w)}]`).join("")}${to}`;
								}
							})
							.join(" | ") + (then === ";" ? "" : ` ${then} `),
				)
				.join(""),
		)
		.join("; ");
const read = (text: string) => {
	const chains = readShell(text);
	return chains && show(chains);
};

describe("words", () => {
	it.each([
		["ls -la src", "[ls][-la][src]"],
		["  ls\t-la  ", "[ls][-la]"],
		["echo 'a b' \"c d\" e\\ f", "[echo][a b][c d][e f]"],
		["echo a'b c'\"d\"e", "[echo][ab cde]"],
		["echo '' \"\"", "[echo][][]"],
		["echo 'it'\\''s'", "[echo][it's]"],
		['echo "a \\"b\\" \\$HOME \\n"', '[echo][a "b" $HOME \\n]'],
		["echo $'a\\tb'", "[echo][a\tb]"],
		["cat a \\\n b", "[cat][a][b]"],
		["cat a\\\nb", "[cat][ab]"],
		["ls *.ts src/**/a?.[jt]s", "[ls][‹*›.ts][src/‹*›‹*›/a‹?›.‹[jt]›s]"],
		["ls '*.ts' \"a?\" \\*", "[ls][*.ts][a?][*]"],
		["ls ~ ~/a a~ '~'", "[ls][{home}][{home}/a][a~][~]"],
		['ls $HOME/a "$HOME" ${HOME}b', "[ls][{home}/a][{home}][{home}b]"],
		["ls $PWD/a $A ${B}c", "[ls][{here}/a][{A}][{B}c]"],
		["echo {a,b}c x{1..3}", "[echo][ac][bc][x1][x2][x3]"],
		["echo {a} '{a,b}'", "[echo][{a}][{a,b}]"],
		["echo $(ls $(pwd)/a)", "[echo][{$([ls][{$([pwd])}/a])}]"],
		["echo a#b # c", "[echo][a#b]"],
		["echo $? $((1 + 2))", "[echo][{number}][{number}]"],
	])("%s", (text, words) => {
		expect(read(text)).toBe(words);
	});
});

describe("commands", () => {
	it.each([
		["a && b || c; d", "[a] && [b] || [c]; [d]"],
		["a | b |& c", "[a] | [b] | [c]"],
		["a\nb\n\n# c\nd", "[a]; [b]; [d]"],
		["A=1 B='x y' c", "A:=1B:=x y[c]"],
		["A=$(b)", "A:={$([b])}"],
		["a > x 2>&1 < y >> z", "[a] >(x) <(y) >>(z)"],
		["a 2>/dev/null", "[a] >(/dev/null)"],
		["a <<< 'x y'", "[a] <<<(x y)"],
		["cat <<'E' | b\nx $A\nE\nc", "[cat] <<(x $A) | [b]; [c]"],
		["cat <<E\nx $A\nE", "[cat] <<(x {A})"],
		["cat <<-E\n\tx\n\tE", "[cat] <<(x)"],
		["(cd a; b)", "([cd][a]; [b])"],
		["{ a; b; } > c", "([a]; [b]) >(c)"],
		[
			"for f in a *.b; do c $f; done | d",
			"for f in [a][‹*›.b] ([c][{f}]) | [d]",
		],
		["while a; do b; done", "either ([a])([b])"],
		[
			"if a; then b; elif c; then d; else e; fi",
			"either ([a])([b])([c])([d])([e])",
		],
		["[[ -f a ]] && b", "test [-f][a] && [b]"],
		["! a", "[a]"],
	])("%s", (text, commands) => {
		expect(read(text)).toBe(commands);
	});
});

it.each([
	"",
	"echo 'a",
	'echo "a',
	"echo $(a",
	"echo `a`",
	"cat <(a)",
	"a >(b)",
	"f() { a; }",
	"function f { a; }",
	"case a in b) c;; esac",
	"select a in b; do c; done",
	"echo $1",
	"echo $@",
	"echo ${a:-b}",
	"echo ${a/b/c}",
	"echo ${!a}",
	"a+=b",
	"ls ~other/a",
	"a &&",
	"| a",
	"a ;; b",
	"for a in b; do c",
	"if a; then b",
	"(a",
	"a)",
	"{ a",
	"$(echo $(echo $(echo $(echo $(echo $(echo $(echo $(echo $(echo a)))))))))",
])("does not read %j", (text) => {
	expect(read(text)).toBe(text === "" ? "" : null);
});

it("takes its time by the length of the text only", () => {
	const start = Date.now();
	for (const piece of [
		"a ",
		"$(",
		"'",
		'"a',
		"{a,",
		"((",
		"[[ ",
		"\\",
		"<<E ",
		"a;",
		"a|",
		"if ",
		"${",
	])
		readShell(piece.repeat(50_000));
	readShell("a ".repeat(500_000));
	expect(Date.now() - start).toBeLessThan(3_000);
});
