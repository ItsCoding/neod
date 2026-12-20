import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// jsdom applies no stylesheets, so what the layout promises is pinned in the source.
const read = (file: string) =>
	readFileSync(resolve(import.meta.dirname, file), "utf8");
const SHEETS = {
	"settings.css": read("settings.css"),
	"access/access.css": read("access/access.css"),
	"network/network.css": read("network/network.css"),
	"updates/updates.css": read("updates/updates.css"),
	"cloudflare/cloudflare.css": read("cloudflare/cloudflare.css"),
};

describe("the Settings and Backups stylesheets", () => {
	it.each(Object.entries(SHEETS))(
		"%s lays out by the app's width, not the screen's",
		(_name, css) => {
			// a window can be narrow on a wide screen: width rules ask the app frame (`@container app`), never the viewport;
			// the one exception is the two-factor set-up dialog's QR code, which is a portal outside every frame
			const withoutDialog = css.replace(
				/@media \(max-width: 719\.98px\)\s*{\s*\.set-qr-wrap[\s\S]*?\n}\n/,
				"",
			);
			expect(withoutDialog).not.toMatch(/@media[^{]*(min|max)-width/);
		},
	);

	it("stack the two and three column grids of the page in a compact frame", () => {
		const css = SHEETS["settings.css"];
		const block =
			/@container app \(max-width: 639\.98px\)\s*{([\s\S]*?)\n}/.exec(css)?.[1];
		expect(block, "a compact @container rule").toBeTruthy();
		expect(block).toMatch(/\.set \.grid-2/);
		expect(block).toMatch(/\.set \.grid-3/);
		expect(block).toMatch(/\.set \.form-grid/);
	});

	it("stack the gateway cards and the update window of the page in a compact frame", () => {
		expect(SHEETS["network/network.css"]).toMatch(
			/@container app \(max-width: 639\.98px\)\s*{[^@]*\.set-gw-modes/,
		);
		expect(SHEETS["updates/updates.css"]).toMatch(
			/@container app \(max-width: 639\.98px\)\s*{\s*\.upd-win/,
		);
	});

	it("use the tokens: the only literal colours are the QR code's white and the swatch's inset shadow", () => {
		for (const [name, css] of Object.entries(SHEETS)) {
			const literal = css.match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g) ?? [];
			const allowed =
				name === "settings.css" ? ["#fff", "rgba(0, 0, 0, 0.25)"] : [];
			expect(literal, name).toEqual(allowed);
		}
	});
});
