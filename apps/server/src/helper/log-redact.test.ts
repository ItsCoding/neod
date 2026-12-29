import { describe, expect, test } from "vitest";
import { PLAIN_LINES, SECRET_LINES } from "./__fixtures__/journal-secrets.js";
import {
	HIDDEN,
	hideSecrets,
	KeysAcrossEntries,
	plainText,
} from "./log-redact.js";

const shown = (line: string) => hideSecrets(plainText(line));

describe("what looks like a secret is hidden", () => {
	test.each(SECRET_LINES)("$name", ({ line, secrets, keeps }) => {
		const { text, hidden } = shown(line);
		for (const secret of secrets) expect(text).not.toContain(secret);
		for (const part of keeps) expect(text).toContain(part);
		expect(text).toContain(HIDDEN);
		expect(hidden).toBeGreaterThan(0);
		// one mark for all: which rule it was is nobody's business
		expect(text).not.toMatch(/\[(?:redacted|secret removed|arguments hidden)/);
	});

	test.each(PLAIN_LINES)("and an ordinary line is left alone: %s", (line) => {
		expect(shown(line)).toEqual({ text: line, hidden: 0 });
	});

	test("every mark is counted", () => {
		const line = "GET /x?code=Pine7Glen&state=Elm3Dale";
		expect(shown(line)).toEqual({
			text: `GET /x?code=${HIDDEN}&state=${HIDDEN}`,
			hidden: 2,
		});
	});
});

describe("text a terminal or a page would obey", () => {
	test("colours, titles, links and cursor moves are gone", () => {
		expect(plainText("a\u001b[31mred\u001b[0m b")).toBe("ared b");
		expect(plainText("x\u001b]0;title\u0007y")).toBe("xy");
		expect(
			plainText("\u001b]8;;https://example.com\u001b\\here\u001b]8;;\u001b\\"),
		).toBe("here");
		expect(plainText("up\u001b[2A\u001b[2Kgone\u009b1mx")).toBe("upgonex");
		// one that never ends takes nothing that follows on the next line
		expect(plainText("a\u001b]0;never\nnext")).toBe("a\nnext");
	});

	test("nothing invisible is left, nor a mark that turns the direction round", () => {
		expect(plainText("to\u200bken\u202e=\u2066x\ufeff\u00ad")).toBe("token=x");
		expect(plainText("a\u0000b\u0008c\u007fd\te")).toBe("a b c d e");
		expect(plainText("a\ud800b")).toBe("a\ufffdb");
		expect(plainText("smile \u{1f642}")).toBe("smile \u{1f642}");
	});

	test("every kind of line break is one", () => {
		expect(plainText("a\r\nb\rc\u2028d\u0085e\u000bf")).toBe(
			"a\nb\nc\nd\ne\nf",
		);
	});
});

describe("a private key over several entries", () => {
	const body = (c: string) => `${c}bC4`.repeat(16);
	const BEGIN = `-----BEGIN ${"RSA PRIVATE"} KEY-----`;
	const END = `-----END ${"RSA PRIVATE"} KEY-----`;
	const HIDE = "[redacted]";

	test("every line of it goes, the lines around it stay", () => {
		const keys = new KeysAcrossEntries();
		const lines = [
			"reading",
			BEGIN,
			"Proc-Type: 4,ENCRYPTED",
			"",
			body("A"),
			body("B"),
			"Zm9v",
			END,
			"done",
		];
		expect(lines.map((line) => keys.next("app", line))).toEqual([
			"reading",
			...Array(7).fill(HIDE),
			"done",
		]);
	});

	test("lines of another program in between are not taken for it, and do not end it", () => {
		const keys = new KeysAcrossEntries();
		expect(keys.next("app", BEGIN)).toBe(HIDE);
		expect(keys.next("other", "hello")).toBe("hello");
		expect(keys.next("app", "Zm9v")).toBe(HIDE);
	});

	test("its body is known without the header: a page can begin in the middle", () => {
		const keys = new KeysAcrossEntries();
		expect(keys.next("app", body("A"))).toBe(HIDE);
		expect(keys.next("app", `key> ${body("B")}`)).toBe(HIDE);
		expect(keys.next("app", "Zm9vYg==")).toBe(HIDE);
		expect(keys.next("app", END)).toBe(HIDE);
		expect(keys.next("app", "all is well")).toBe("all is well");
	});

	test("a program that says something else is out of the key", () => {
		const keys = new KeysAcrossEntries();
		expect(keys.next("app", BEGIN)).toBe(HIDE);
		expect(keys.next("app", "could not read the file, sorry")).toBe(
			"could not read the file, sorry",
		);
		expect(keys.next("app", "word")).toBe("word");
	});

	test("in one entry with line breaks it is one mark", () => {
		expect(
			new KeysAcrossEntries().next(
				"app",
				`a\n${BEGIN}\n${body("A")}\n${END}\nb`,
			),
		).toBe(`a\n${HIDE}\nb`);
	});

	test("the id of a container is not a key", () => {
		const id = "9f3a7c21e0b84d56".repeat(4);
		expect(new KeysAcrossEntries().next("docker", id)).toBe(id);
	});
});

describe("text made to be slow", () => {
	const N = 100_000;
	test.each([
		["one word", "a".repeat(N)],
		["groups that nearly are a key", "abcdefg-".repeat(N / 8)],
		["groups with spaces", "abcdefg ".repeat(N / 8)],
		["names without a value", "token".repeat(N / 5)],
		["addresses", "https://a:".repeat(N / 10)],
		["slashes", "/l/".repeat(N / 3)],
		["queries", "?code".repeat(N / 5)],
		["escapes", "\u001b]".repeat(N / 2)],
		["escapes with numbers", "\u001b[1;".repeat(N / 4)],
		["cookies", "Cookie:".repeat(N / 7)],
		["commands", "COMMAND=x ".repeat(N / 10)],
		["environments", "ENV= ; ".repeat(N / 7)],
		["cron", "(a) CMD (".repeat(N / 9)],
		["key headers", "-----BEGIN PRIVATE KEY".repeat(N / 22)],
		["base64", "eyJ".repeat(N / 3)],
		["spaces", " ".repeat(N)],
		["line breaks", "\n".repeat(N)],
	])("%s", (_name, text) => {
		const start = performance.now();
		const keys = new KeysAcrossEntries();
		hideSecrets(keys.next("x", plainText(text)));
		expect(performance.now() - start).toBeLessThan(4000);
	});
});
