import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// jsdom applies no stylesheets, so what the layout promises is pinned in the source.
const css = readFileSync(resolve(import.meta.dirname, "disk.css"), "utf8");

describe("the Disk stylesheet", () => {
	it("lays out by the app's width, not the screen's", () => {
		expect(css).not.toMatch(/@media[^{]*(min|max)-width/);
		expect(css).toMatch(/@container app \(max-width: 719\.98px\)/);
	});

	it("puts the chart above the list in a narrow frame", () => {
		expect(css).toMatch(
			/@container app \(max-width: 719\.98px\)\s*{\s*\.dsk-main\s*{\s*grid-template-columns: minmax\(0, 1fr\)/,
		);
	});

	it("uses tokens for colour, so both themes work", () => {
		const hardcoded = css.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
		// the five extra chart hues are the only literal colours
		expect(hardcoded).toHaveLength(5);
	});
});
