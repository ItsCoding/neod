import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// jsdom applies no stylesheets, so the launcher's tile size is pinned in the source. The Dock's unlayered `.dk-t` rule
// (100% wide) beats the palette's layered 26 px rule, so the launcher needs its own unlayered rule to keep the size.
const css = readFileSync(resolve(import.meta.dirname, "desktop.css"), "utf8");

/** The declarations of the first rule whose selector is exactly `selector`. */
function declarations(selector: string): string {
	const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = css.match(new RegExp(`(?:^|\\n)${escaped} \\{([^}]*)\\}`));
	if (!match?.[1]) throw new Error(`no rule for ${selector}`);
	return match[1];
}

describe("an app window's title bar", () => {
	it("keeps the sign-in tag on one line", () => {
		expect(declarations(".wv-tag")).toMatch(/white-space:\s*nowrap;/);
	});
});

describe("the launcher's palette tiles", () => {
	it("keep the palette's 26 px square, not the Dock's full-width tile", () => {
		const rule = declarations(".wm-spot .pal-item .tile.dk-t");
		expect(rule).toMatch(/width:\s*26px;/);
		expect(rule).toMatch(/height:\s*26px;/);
		expect(rule).toMatch(/aspect-ratio:\s*auto;/);
	});

	it("draw the app's icon at the palette's 14 px", () => {
		expect(declarations(".wm-spot .pal-item .tile.dk-t .i")).toMatch(
			/width:\s*14px;/,
		);
	});

	it("keep the plain surface only for untoned tiles", () => {
		expect(
			declarations(".wm-spot .pal-item .tile:not(.dk-t, :has(> .ai-img))"),
		).toMatch(/background:\s*var\(--surface-2\);/);
		expect(declarations(".wm-spot .pal-item .tile")).not.toMatch(/background/);
	});

	it("keep an app's own picture on its light tile", () => {
		expect(declarations(".wm-spot .pal-item .tile:has(> .ai-img)")).toMatch(
			/background:/,
		);
	});
});

describe("the window's body", () => {
	it("draws no focus ring: it is where the keys go when nothing in it has them, not a control", () => {
		expect(declarations(".wm-body:focus-visible")).toMatch(/outline:\s*none;/);
	});
});
