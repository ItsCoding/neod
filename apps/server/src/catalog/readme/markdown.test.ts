import { describe, expect, test } from "vitest";
import { findImages, readableMarkdown, resolveRef } from "./markdown.js";

const BASE = "https://raw.githubusercontent.com/o/r/HEAD/";

describe("resolveRef", () => {
	test("makes relative paths absolute and keeps only http(s)", () => {
		expect(resolveRef("docs/a.png", BASE)).toBe(`${BASE}docs/a.png`);
		expect(resolveRef("./docs/a.png", BASE)).toBe(`${BASE}docs/a.png`);
		expect(resolveRef("/o/r/HEAD/a.png", BASE)).toBe(`${BASE}a.png`);
		expect(resolveRef("//example.org/a.png", BASE)).toBe(
			"https://example.org/a.png",
		);
		expect(resolveRef("https://example.org/a.png", BASE)).toBe(
			"https://example.org/a.png",
		);
		for (const bad of [
			"javascript:alert(1)",
			"data:image/png;base64,AAAA",
			"file:///etc/passwd",
			"ftp://example.org/a.png",
			"",
			"   ",
			"http://",
		])
			expect(resolveRef(bad, BASE), bad).toBeNull();
	});
});

describe("findImages", () => {
	test("finds markdown and HTML images in the order they come, relative ones resolved", () => {
		const text = [
			"# Title",
			"![First](docs/one.png)",
			'<p align="center"><img src="docs/two.png" alt="Second one" width="300"></p>',
			"[![Linked](https://example.org/three.png)](https://example.org)",
			"![](<docs/with space.png>)",
			'![Titled](docs/four.png "A title")',
			"<img alt='Single' src='docs/five.png'>",
		].join("\n");
		expect(findImages(text, BASE)).toEqual([
			{ url: `${BASE}docs/one.png`, alt: "First" },
			{ url: `${BASE}docs/two.png`, alt: "Second one" },
			{ url: "https://example.org/three.png", alt: "Linked" },
			{ url: `${BASE}docs/with%20space.png`, alt: "" },
			{ url: `${BASE}docs/four.png`, alt: "Titled" },
			{ url: `${BASE}docs/five.png`, alt: "Single" },
		]);
	});

	test("lists an image once, and leaves out what is not an http(s) address", () => {
		const text = [
			"![a](x.png) ![b](x.png)",
			"![c](javascript:alert(1))",
			"![d](data:image/png;base64,AAAA)",
			'<img src="file:///etc/passwd">',
			"<img>",
		].join("\n");
		expect(findImages(text, BASE)).toEqual([{ url: `${BASE}x.png`, alt: "a" }]);
	});

	test("does not look inside code", () => {
		const text = [
			"```md",
			"![in a block](block.png)",
			"```",
			"Use `![inline](inline.png)` like that.",
			"![real](real.png)",
		].join("\n");
		expect(findImages(text, BASE).map((i) => i.url)).toEqual([
			`${BASE}real.png`,
		]);
	});
});

describe("readableMarkdown", () => {
	test("takes out images and HTML, and keeps the words and the links", () => {
		const text = [
			"<!-- a comment -->",
			'<p align="center">',
			'  <img src="logo.png" width="100">',
			"</p>",
			"",
			"# Title",
			"",
			"![shot](shot.png)",
			"",
			'Some <b>bold</b> words<br>and a <a href="https://example.org">link</a>.',
			"",
			"[![Build](https://img.shields.io/b.svg)](https://ci.example.org) after the badge",
			"",
			"<details><summary>More</summary>",
			"Hidden text",
			"</details>",
			"<script>alert(1)</script>",
			"<picture><source srcset=x><img src=y></picture>",
		].join("\n");
		const out = readableMarkdown(text);
		expect(out).not.toMatch(
			/<\/?(p|img|b|a|details|summary|script|picture|source)\b/i,
		);
		expect(out).not.toContain("<!--");
		expect(out).not.toContain("![");
		expect(out).toContain("# Title");
		expect(out).toContain("Some bold words");
		expect(out).toContain("and a link.");
		expect(out).toContain("Hidden text");
		expect(out).toContain("after the badge");
		expect(out).not.toContain("alert(1)");
		expect(out).not.toMatch(/\n{3,}/);
	});

	test("leaves code, autolinks and addresses alone", () => {
		const text = [
			"```html",
			'<img src="a.png"> <div>kept</div>',
			"```",
			"Write `<div>` or `![x](y.png)` in your page.",
			"Visit <https://example.org/a> or mail <me@example.org>.",
		].join("\n");
		const out = readableMarkdown(text);
		expect(out).toContain('<img src="a.png"> <div>kept</div>');
		expect(out).toContain("`<div>`");
		expect(out).toContain("`![x](y.png)`");
		expect(out).toContain("<https://example.org/a>");
		expect(out).toContain("<me@example.org>");
	});

	test("drops carriage returns and NUL characters", () => {
		expect(readableMarkdown("a\r\nb\0c\r\n")).toBe("a\nbc");
	});
});

describe("a README written to be slow", () => {
	// every piece repeated to 64 KB and to the 512 KB the README may have: a scan that looks for a closing mark that never comes
	// is quadratic at each of these; the work is bounded now, and only the first 128 KB are used
	const PIECES = [
		"![",
		"![a](",
		"![](",
		"<video ",
		"<picture ",
		"<img ",
		"<img src=",
		"<svg ",
		"<!--",
		"<",
		"<a ",
		"[",
		"[](",
		"](",
		"`",
		"```\n",
		"\n```x",
		"~~~\n",
		" ",
		"\t",
		"\n",
		"<br ",
		"</",
		"</p ",
		"<https:",
	];
	const sized = (piece: string, bytes: number) =>
		piece.repeat(Math.ceil(bytes / piece.length)).slice(0, bytes);

	test.each(
		PIECES.flatMap((piece) =>
			[64 * 1024, 512 * 1024].map((bytes) => [piece, bytes] as const),
		),
	)("%j x %i bytes is read in well under 200 ms", (piece, bytes) => {
		const text = sized(piece, bytes);
		const t0 = performance.now();
		findImages(text, BASE);
		readableMarkdown(text);
		expect(performance.now() - t0).toBeLessThan(200);
	});

	test("an unclosed block or comment loses only its opening", () => {
		expect(readableMarkdown("a <video src=x> b <!-- c")).toBe("a  b  c");
		expect(readableMarkdown("a <picture><img src=x></picture> b")).toBe("a  b");
		expect(readableMarkdown("x <!-- gone --> y")).toBe("x  y");
	});

	test("uses only the first 128 KB", () => {
		const late = `${"x ".repeat(80 * 1024)}![late](late.png)`;
		expect(findImages(late, BASE)).toEqual([]);
		expect(readableMarkdown(late).length).toBeLessThanOrEqual(128 * 1024);
	});
});
