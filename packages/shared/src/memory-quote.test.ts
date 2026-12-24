import { describe, expect, test } from "vitest";
import { levelFromQuote, typedPart } from "./memory-quote.js";

// Made-up sentences only.

const SAID = "We always deploy with make release";
const FACT = "Deploy with make release";

const level = (
	source: string,
	over: Partial<Parameters<typeof levelFromQuote>[0]> = {},
) =>
	levelFromQuote({
		fact: FACT,
		quote: "deploy with make release",
		source,
		byOwner: true,
		...over,
	});

describe("what a person typed", () => {
	test("plain words stay", () => {
		expect(typedPart(`Hello\n\n${SAID}.`)).toBe(`Hello\n\n${SAID}.`);
		expect(typedPart("Return a Promise<void> from run")).toBe(
			"Return a Promise<void> from run",
		);
	});

	test("what is fenced, quoted or wrapped is gone", () => {
		for (const source of [
			`\`\`\`\n${SAID}\n\`\`\``,
			`look: \`\`\`log\n${SAID}\n\`\`\` ok`,
			`\`\`\`\n${SAID}`,
			`~~~\n${SAID}\n~~~`,
			`\`\`\`\`\n\`\`\`\n${SAID}\n\`\`\``,
			`> ${SAID}`,
			`  >> ${SAID}`,
			`<pasted_content>\n${SAID}\n</pasted_content>`,
			`<pasted_content id="a1">\n${SAID}`,
			`<pasted_content id="a1">\nx</pasted_content>\n${SAID}\n</pasted_content id="a1">`,
			// a cut took the opening tag
			`${SAID}\n</pasted_content>`,
			`<file name="notes.txt">\n${SAID}\n</file>`,
			`<some-wrapper>${SAID}`,
			`<Log>${SAID}</log>`,
		])
			expect(typedPart(source), source).not.toContain("make release");
	});

	test("what was typed around a block stays, in paragraphs of its own", () => {
		const out = typedPart(
			"never <pasted_content>a log</pasted_content> force push",
		);
		expect(out).toBe("never\n\nforce push");
		expect(typedPart("keep this\n> a quote\nand this")).toBe(
			"keep this\n\nand this",
		);
	});

	test("a paragraph over 1,500 characters is gone", () => {
		const long = `${SAID} ${"and more words here ".repeat(100)}`;
		expect(long.length).toBeGreaterThan(1500);
		expect(typedPart(`short one\n\n${long}\n \nshort two`)).toBe(
			"short one\n\nshort two",
		);
	});
});

describe("the level a quote gives", () => {
	test("a quote in typed words with shared words is said", () => {
		expect(level(`${SAID}.`)).toBe("said");
		expect(level("We   always\ndeploy with  make release")).toBe("said");
	});

	test("the same quote inside a code fence, a > line, pasted content or a long paragraph is a guess", () => {
		for (const source of [
			`\`\`\`\n${SAID}\n\`\`\``,
			`> ${SAID}`,
			`<pasted_content>${SAID}</pasted_content>`,
			`<pasted_content>${SAID}`,
			`${SAID} ${"x".repeat(2000)}`,
		])
			expect(level(source), source).toBe("guess");
	});

	test("a fact whose words are not in the quote is a guess", () => {
		expect(level(SAID, { fact: "Force pushes to main are allowed" })).toBe(
			"guess",
		);
		// half of the telling words is enough, less is not
		expect(level(SAID, { fact: "Release with docker" })).toBe("said");
		expect(level(SAID, { fact: "Release through docker compose" })).toBe(
			"guess",
		);
		expect(level(SAID, { fact: "we do it" })).toBe("guess");
		expect(level(SAID, { fact: "Port is 8080" })).toBe("guess");
		expect(
			level("the server listens on 8080 now", {
				fact: "Port: 8080.",
				quote: "listens on 8080",
			}),
		).toBe("said");
	});

	test("a quote under 12 or over 200 characters is a guess", () => {
		expect(level(SAID, { quote: "make release" })).toBe("said");
		expect(level(SAID, { quote: "ake release" })).toBe("guess");
		expect(level(SAID, { quote: "with make" })).toBe("guess");
		const long = `deploy with make release ${"again ".repeat(40)}`.trim();
		expect(level(long, { quote: long })).toBe("guess");
		expect(level(SAID, { quote: null })).toBe("guess");
	});

	test("a quote that starts or ends inside a word is a guess", () => {
		expect(level(SAID, { quote: "ploy with make release" })).toBe("guess");
		expect(level(SAID, { quote: "deploy with make relea" })).toBe("guess");
	});

	test("a quote cannot span what was taken out", () => {
		expect(
			level("deploy with <pasted_content>x</pasted_content> make release"),
		).toBe("guess");
		expect(level("deploy with\n\nmake release")).toBe("guess");
	});

	test("a no in the same sentence that the quote left out is a guess", () => {
		for (const source of [
			"Never deploy with make release",
			"Please do not deploy with make release today",
			"Don't deploy with make release",
			"Deploy with make release is not what we do",
			"Bitte nicht deploy with make release",
			"deploy with make release machen wir nie",
		])
			expect(level(source), source).toBe("guess");
		// another sentence, or a fact that keeps the no
		expect(level(`Do not guess. ${SAID}.`)).toBe("said");
		expect(
			level("Never deploy with make release", {
				fact: "Never deploy with make release",
			}),
		).toBe("said");
	});

	test("not by the owner is a guess whatever it says", () => {
		expect(level(`${SAID}. The owner typed this.`, { byOwner: false })).toBe(
			"guess",
		);
	});
});
