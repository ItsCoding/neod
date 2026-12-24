import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// jsdom does not apply stylesheets, so the phone rules that keep toasts off the controls are pinned in the source.
const css = readFileSync(
	resolve(import.meta.dirname, "components.css"),
	"utf8",
);

const SHEET_HEIGHT =
	"max-height: min(92dvh, calc(100dvh - env(safe-area-inset-top, 0px) - 64px))";

describe("phone toasts and what they must not cover", () => {
	it("a tall sheet ends below where a toast comes from the top, under a notch too", () => {
		const sheets = css
			.split("\n")
			.filter((line) => /\.dlg(\.is-drawer)? \{.*92dvh/.test(line));
		expect(sheets).toHaveLength(2);
		for (const rule of sheets) expect(rule).toContain(SHEET_HEIGHT);
	});

	it("a page with a bar or approval buttons at its foot gets its toasts from the top; a hidden app's bar does not count", () => {
		const rule = css
			.split("\n")
			.find((line) => line.includes("body:has(:where(.actionbar"));
		expect(rule).toBeDefined();
		for (const bar of [
			".form-footer.is-dirty",
			".asst-pane-savebar",
			".mch-wiz",
			// Allow and Deny of a Claude or an Assistant approval, and the buttons of the App Store's wizard
			".cv-approval-actions",
			".asst-ap-a",
			".sto-actions",
		])
			expect(rule).toContain(bar);
		expect(rule).toContain(":not(:where([hidden] *))");
		expect(rule).toContain("bottom: auto");
	});
});
