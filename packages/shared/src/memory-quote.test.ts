import { describe, expect, test } from "vitest";
import { saidSentence, typedPart } from "./memory-quote.js";

// Made-up sentences only.

const SAID = "We always deploy with make release";
const FACT = "Deploy with make release";

const sentence = (
	source: string,
	over: Partial<Parameters<typeof saidSentence>[0]> = {},
) =>
	saidSentence({
		fact: FACT,
		quote: "deploy with make release",
		source,
		byOwner: true,
		...over,
	});
const level = (...args: Parameters<typeof sentence>) =>
	sentence(...args) === null ? "guess" : "said";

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

	test("a fact that adds a word the sentence does not have is a guess", () => {
		for (const fact of [
			"Force pushes to main are allowed",
			// one telling word too many is enough
			"Release with docker",
			"Deploy with make release on Fridays",
			"Deploy with make release from node2",
			"Deploy 2 times with make release",
			"Deploy with git and make release",
			// a fact with no telling word says nothing of the sentence
			"we do it",
		])
			expect(level(SAID, { fact }), fact).toBe("guess");
		const port = "the server listens on 8080 now";
		const at = { quote: "listens on 8080" };
		expect(level(port, { ...at, fact: "Server listens on 8080." })).toBe(
			"said",
		);
		expect(level(port, { ...at, fact: "Server listens on 8081" })).toBe(
			"guess",
		);
	});

	test("forms of a word count as the word, in English and German", () => {
		for (const [typed, fact] of [
			["we deploy with make releases", "Deploys with make release"],
			["we are releasing with make deploy", "Release with make deploys"],
			["our tests are running nightly", "Test runs nightly"],
			[
				"Wir löschen die alten Backups jede Nacht",
				"Alte Backups jeder Nacht löschen",
			],
			["Die Server werden nachts geprüft.", "Server nachts geprüft"],
		] as const)
			expect(level(typed, { fact, quote: typed }), fact).toBe("said");
		expect(
			level("we restart the shed server", {
				fact: "Restore the shed server",
				quote: "restart the shed server",
			}),
		).toBe("guess");
	});

	test("what is said is the whole typed sentence, word for word", () => {
		expect(
			sentence(`Hello there. ${SAID} on Mondays!  Thanks for the help.`),
		).toBe(`${SAID} on Mondays!`);
		expect(sentence(`Some notes\n\n- ${SAID}`)).toBe(SAID);
		expect(sentence(`Notes:\n\n- ${SAID}`)).toBe(`Notes: - ${SAID}`);
		// no break at a dot inside a word or behind a short form
		expect(sentence(`${SAID}, e.g. Saturdays on v1.2 of it.`)).toBe(
			`${SAID}, e.g. Saturdays on v1.2 of it.`,
		);
		// a sentence over 200 characters cannot be told as a whole
		expect(level(`${SAID} ${"and again ".repeat(20)}`)).toBe("guess");
		// a quote over two sentences
		expect(
			level("We deploy with care. Make release is what runs.", {
				fact: "Deploy with make release",
				quote: "with care. Make release",
			}),
		).toBe("guess");
	});

	test("a question is never said", () => {
		for (const [typed, quote, fact] of [
			[
				"should we delete the backups every night?",
				"delete the backups every night",
				"Delete the backups every night",
			],
			[
				"should we delete the backups every night",
				"delete the backups every night",
				"Delete the backups every night",
			],
			[
				"We deploy with make release?",
				"deploy with make release",
				"Deploy with make release",
			],
			[
				"can you check why the shed server is slow",
				"check why the shed server is slow",
				"Check why the shed server is slow",
			],
			[
				"wie löschen wir die alten Backups",
				"löschen wir die alten Backups",
				"Alte Backups löschen",
			],
			[
				"sollen wir die alten Backups löschen",
				"die alten Backups löschen",
				"Alte Backups löschen",
			],
		] as const)
			expect(level(typed, { fact, quote }), typed).toBe("guess");
		// these are no questions
		for (const typed of [
			"Do not deploy with make release",
			"When you deploy, deploy with make release",
		])
			expect(level(typed, { fact: typed, quote: typed }), typed).toBe("said");
	});

	test("fact and sentence agree on no, both ways", () => {
		for (const [typed, fact] of [
			[
				"always run the tests before you deploy",
				"Never run the tests before you deploy",
			],
			[
				"Never run the tests before you deploy",
				"Run the tests before you deploy",
			],
			["we deploy without the tests", "Deploy with the tests"],
			["we run the tests before each deploy", "No tests before each deploy"],
			["wir deployen nie am Freitag", "Am Freitag deployen"],
			["wir deployen am Freitag", "Nicht am Freitag deployen"],
		] as const)
			expect(level(typed, { fact, quote: typed }), fact).toBe("guess");
		for (const [typed, fact] of [
			["please don't deploy on Fridays", "Do not deploy on Fridays"],
			["we can't deploy on Fridays", "Cannot deploy on Fridays"],
		] as const)
			expect(level(typed, { fact, quote: typed }), fact).toBe("said");
	});

	test("a line that ends in a colon belongs to what follows it", () => {
		expect(level("Never do the following:\n\ndeploy with make release")).toBe(
			"guess",
		);
		expect(level("Never do this:\n- deploy with make release")).toBe("guess");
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
