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
