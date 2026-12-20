import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// jsdom does not apply stylesheets, so the rules Maintenance depends on in a native app frame are pinned in the source.
const read = (file: string) =>
	readFileSync(resolve(import.meta.dirname, file), "utf8");

describe("maintenance.css in a native app frame", () => {
	const css = read("maintenance.css");

	it("lays out for the width of the app, not of the screen", () => {
		const block =
			/@container app \(max-width: 639\.98px\) \{([\s\S]*?)\n\}/.exec(css)?.[1];
		expect(block, "a container rule for the compact frame").toBeTruthy();
		expect(block).toMatch(/\.mx-rowbtn\s*\{[^}]*grid-template-areas/);
		expect(block).toMatch(
			/\.mx-vsplit\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/,
		);
	});

	it("points the chevron of a row that is a link to the right (it is not a toggle)", () => {
		// the row's chevron is drawn turned for a toggle; a link's own icon already points right
		expect(css).toMatch(/a\.mx-rowbtn \.mx-chev\s*\{[^}]*transform:\s*none/);
	});

	it("draws a finding's screen like its sheet", () => {
		expect(css).toMatch(/\.mx-cve\.is-sheet,\s*\n\.mx-cve\.is-screen \{/);
	});
});

describe("changelogs.css in a native app frame", () => {
	it("puts the report under the list in a compact frame", () => {
		const css = read("changelogs/changelogs.css");
		const block =
			/@container app \(max-width: 639\.98px\) \{([\s\S]*?)\n\}/.exec(css)?.[1];
		expect(block).toMatch(
			/\.mx-split\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/,
		);
	});
});
