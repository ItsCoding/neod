import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// jsdom does not apply stylesheets, so the rules are pinned in the source.
const css = readFileSync(
	resolve(import.meta.dirname, "components.css"),
	"utf8",
);
const overrides = readFileSync(
	resolve(import.meta.dirname, "overrides.css"),
	"utf8",
);

// An idle window ends every animation (overrides.css), which left a bar of a fixed 35 % standing: it read as progress.
describe("a bar of unknown progress in an idle window", () => {
	it.each([
		"html[data-idle] .progress.is-indeterminate > i",
		"html[data-idle] .refreshing-bar::after",
	])("%s is full width and dimmed, with nothing moving", (selector) => {
		const rule = css.split("\n").find((line) => line.startsWith(selector));
		expect(rule, selector).toBeDefined();
		expect(rule).toMatch(/width: 100%/);
		expect(rule).toMatch(/opacity: \.\d+/);
		expect(rule).not.toMatch(/animation/);
	});

	it("the idle rule that ends animations stays as it is", () => {
		expect(overrides).toContain("animation-iteration-count: 1 !important;");
	});
});
