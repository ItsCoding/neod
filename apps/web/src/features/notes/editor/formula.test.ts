// @vitest-environment jsdom
// A formula comes from a page: it may be hostile. Nothing in it is followed, loaded or styled, and none runs for long.
import { describe, expect, it } from "vitest";
import { MAX_FORMULA, renderFormula } from "./formula";

async function draw(tex: string, display = true) {
	const target = document.createElement("div");
	const result = await renderFormula(target, tex, display);
	return { target, result };
}

describe("renderFormula", () => {
	it("draws a formula", async () => {
		const { target, result } = await draw("T = \\frac{a}{b}");
		expect(result).toEqual({ ok: true });
		expect(target.querySelector(".katex")).not.toBeNull();
		// for a screen reader
		expect(target.querySelector("math")).not.toBeNull();
	});

	it.each([
		"\\href{javascript:alert(1)}{x}",
		"\\url{https://example.com}",
		"\\includegraphics{https://example.com/a.png}",
		"\\htmlStyle{position:fixed;inset:0}{x}",
		"\\htmlClass{notes-editor}{x}",
		"\\htmlId{root}{x}",
		"\\htmlData{neo=1}{x}",
	])("neither links, loads nor styles: %s", async (tex) => {
		const { target } = await draw(tex);
		expect(target.querySelector("a, img, [href], [src]")).toBeNull();
		expect(target.querySelector(".notes-editor, #root, [data-neo]")).toBeNull();
		for (const element of target.querySelectorAll("[style]"))
			expect(element.getAttribute("style")).not.toContain("fixed");
	});

	it.each([
		["a macro that calls itself", "\\def\\a{\\a}\\a"],
		[
			"a macro that grows",
			`\\def\\x{${"y".repeat(1000)}}\\def\\a{${"\\x".repeat(300)}}\\a`,
		],
	])("ends %s with a message", async (_name, tex) => {
		const start = performance.now();
		const { target, result } = await draw(tex);
		expect(result.ok).toBe(false);
		expect(target.textContent).toBe("");
		expect(performance.now() - start).toBeLessThan(2000);
	});

	it("caps sizes, so that nothing covers the screen", async () => {
		const { target } = await draw("\\rule{100000em}{100000em}");
		// what is seen; the MathML beside it is for a screen reader and is not shown
		const shown = target.querySelector(".katex-html")?.innerHTML ?? "";
		const sizes = [...shown.matchAll(/([\d.]+)em/g)].map((m) => Number(m[1]));
		expect(Math.max(...sizes)).toBeLessThanOrEqual(10);
	});

	it("does not take a text that is too long", async () => {
		const { result } = await draw("x".repeat(MAX_FORMULA + 1));
		expect(result).toEqual({
			ok: false,
			reason: `The formula is longer than ${MAX_FORMULA} characters.`,
		});
	});

	it("says what is wrong, and does not put the text into the page as markup", async () => {
		const { target, result } = await draw("\\frac{<img src=x onerror=1>");
		expect(result.ok).toBe(false);
		expect(target.querySelector("img")).toBeNull();
	});
});

// Deeply nested drawing takes a browser tab down: it is refused before it gets near the page.
describe("a formula nested deeply", () => {
	const nest = (open: string, close: string, times: number) =>
		`${open.repeat(times)}x${close.repeat(times)}`;

	it.each([
		["braces", nest("{", "}", 31)],
		["roots", nest("\\sqrt{", "}", 40)],
		["fractions", nest("\\frac{1}{", "}", 40)],
		["lines above", nest("\\overline{", "}", 40)],
		["frames", nest("\\boxed{", "}", 40)],
		["brackets", nest("\\left(", "\\right)", 40)],
		["environments", nest("\\begin{matrix}", "\\end{matrix}", 40)],
		["arrays", nest("\\begin{array}{c}", "\\end{array}", 40)],
		["powers", nest("x^{", "}", 40)],
		["indices", nest("x_{", "}", 40)],
		[
			"roots by a macro",
			`\\def\\s#1{${nest("\\sqrt{", "}", 4).replace("x", "#1")}}${nest("\\s{", "}", 10)}`,
		],
		["280 roots", nest("\\sqrt{", "}", 280)],
	])("is refused: %s", async (_name, tex) => {
		const { target, result } = await draw(tex);
		expect(result).toEqual({
			ok: false,
			reason: "The formula is nested too deeply to be drawn.",
		});
		expect(target.childNodes.length).toBe(0);
	});

	it.each([
		["30 braces", nest("{", "}", 30)],
		["8 fractions", nest("\\frac{1}{", "}", 8)],
		["8 roots", nest("\\sqrt{", "}", 8)],
		["50 roots side by side", "\\sqrt{2}".repeat(50)],
		["braces that are signs", "\\{".repeat(40)],
		[
			"a matrix",
			"\\begin{pmatrix}\\frac{a}{b} & \\sqrt{c^2} \\\\ 1 & 2\\end{pmatrix}",
		],
	])("but not %s", async (_name, tex) => {
		expect((await draw(tex)).result).toEqual({ ok: true });
	});
});
