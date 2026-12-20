import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// jsdom applies no stylesheets, so what the layout promises is pinned in the source.
const css = readFileSync(resolve(import.meta.dirname, "drop.css"), "utf8");

describe("the Drop stylesheet", () => {
	it("lays out by the app's width, not the screen's", () => {
		expect(css).not.toMatch(/@media[^{]*(min|max)-width/);
		expect(css).toMatch(/@container app \(max-width: 719\.98px\)/);
	});

	it("uses tokens for colour, so both themes work", () => {
		expect(css.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []).toHaveLength(0);
	});
});
