import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// jsdom does not apply stylesheets, so the rules Notes depends on in a native app frame are pinned in the source.
const css = readFileSync(resolve(import.meta.dirname, "notes.css"), "utf8");

/** The body of the first rule whose selector list contains `selector`. */
function rule(selector: string): string | null {
	const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = new RegExp(
		`(?:^|[}\\s,])${escaped}\\s*(?:,[^{]*)?{([^}]*)}`,
		"m",
	).exec(css);
	return match?.[1] ?? null;
}

describe("notes.css in a native app frame", () => {
	it("lets the page take the whole box when the tree is in the window's sidebar column", () => {
		expect(rule(".nt[data-native]")).toMatch(
			/grid-template-columns:\s*minmax\(0,\s*1fr\)/,
		);
	});

	it("shows the list or the page, one at a time, in a compact frame, and the back button with it", () => {
		expect(
			rule('.nt[data-native="compact"][data-pane="tree"] .nt-main'),
		).toMatch(/display:\s*none/);
		expect(
			rule('.nt[data-native="compact"][data-pane="note"] .nt-side'),
		).toMatch(/display:\s*none/);
		expect(rule('.nt[data-native="compact"] .nt-back')).toMatch(
			/display:\s*inline-grid/,
		);
	});

	it("leaves the narrow rules of the plain box to boxes that are not in a native frame", () => {
		expect(css).toMatch(
			/\.nt:not\(\[data-native\]\)\[data-pane="tree"\] \.nt-main/,
		);
	});

	it("fills the window's two columns edge to edge instead of the frame's padding", () => {
		expect(
			rule('.nx-frame[data-app-frame="notes"]:has(> .nx-side) > .nx-main'),
		).toMatch(/padding:\s*0/);
		expect(rule('.nx-frame[data-app-frame="notes"] > .nx-side')).toMatch(
			/padding:\s*0/,
		);
	});

	it("lets the tags flow behind the title and wrap below it", () => {
		expect(rule(".nt-titlerow")).toMatch(/flex-wrap:\s*wrap/);
		// the chips and the field are items of the title's row themselves, so they wrap one by one
		expect(rule(".nt-tags")).toMatch(/display:\s*contents/);
	});

	it("fills the phone screen under the large title and above the dock", () => {
		expect(rule(".nx-scroll:has(> .nt-box)")).toMatch(
			/padding:\s*0 0 calc\(var\(--nx-dock-h\)/,
		);
		expect(rule(".nx-scroll:has(> .nt-box) > .nt-box")).toMatch(/flex:\s*1/);
	});
});
