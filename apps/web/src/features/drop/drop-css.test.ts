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

	it("keeps the icon off the name where the list is no longer a grid", () => {
		// the columns' gap is on the list; a narrow frame makes the list a block, and each row needs its own
		const narrow = css.slice(css.indexOf("@container app (max-width: 859px)"));
		expect(narrow).toMatch(
			/\.dr-row \{[^}]*grid-template-columns: auto minmax\(0, 1fr\);[^}]*column-gap: 12px;/,
		);
	});

	it("uses tokens for colour, so both themes work", () => {
		expect(css.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []).toHaveLength(0);
	});
});
