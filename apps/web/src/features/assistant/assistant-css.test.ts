import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// jsdom does not apply stylesheets, so the rules the Assistant depends on in a native app frame are pinned in the source.
const css = readFileSync(resolve(import.meta.dirname, "assistant.css"), "utf8");

/** The body of the first rule whose selector list contains `selector`. */
function rule(selector: string): string | null {
	const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = new RegExp(
		`(?:^|[}\\s,])${escaped}\\s*(?:,[^{]*)?{([^}]*)}`,
		"m",
	).exec(css);
	return match?.[1] ?? null;
}

describe("assistant.css in a native app frame", () => {
	it("a hidden rail or chat column is not drawn, whatever display the class gives it", () => {
		expect(rule(".asst-rail[hidden]")).toMatch(/display:\s*none/);
		expect(rule(".asst-main[hidden]")).toMatch(/display:\s*none/);
	});

	it("fills the window's two columns edge to edge instead of the frame's padding, the rail inside the sidebar column", () => {
		expect(
			rule('.nx-frame[data-app-frame="assistant"]:has(> .nx-side) > .nx-main'),
		).toMatch(/padding:\s*0/);
		expect(rule('.nx-frame[data-app-frame="assistant"] > .nx-side')).toMatch(
			/padding:\s*0/,
		);
		expect(rule(".asst-side > .asst-rail")).toMatch(/width:\s*100%/);
		expect(rule(".wm-body.view:has(.asst)")).toMatch(/padding:\s*0/);
	});

	it("a compact frame shows the rail as a full-width screen, not as the phone's sheet", () => {
		const body = rule('.asst[data-native="compact"] .asst-rail');
		expect(body).toMatch(/position:\s*static/);
		expect(body).toMatch(/width:\s*100%/);
		expect(body).toMatch(/transform:\s*none/);
	});

	it("a compact frame leaves the title, and the phone the pane's header, to the navigation bar", () => {
		expect(rule('.asst[data-native="compact"] .asst-ttl b')).toMatch(
			/display:\s*none/,
		);
		expect(
			rule('.asst[data-native="compact"][data-host="phone"] .asst-pn-h'),
		).toMatch(/display:\s*none/);
	});

	it("a narrow desktop window keeps the pane's header: it has no navigation bar, the header is its way back to the list", () => {
		expect(rule('.asst[data-native="compact"] .asst-pn-h')).toBeNull();
	});

	it("keeps the composer above the soft keyboard and the console clear of the status bar", () => {
		expect(rule('.asst[data-native="compact"] .asst-comp')).toMatch(
			/margin-bottom:\s*var\(--kb,\s*0px\)/,
		);
		expect(rule('.asst[data-native="compact"] .asst-cn')).toMatch(
			/env\(safe-area-inset-top/,
		);
	});

	it("fills what the phone's large title leaves", () => {
		expect(rule(".nx-scroll:has(> .asst)")).toMatch(/padding:\s*0/);
		expect(rule(".nx-scroll:has(> .asst) > .asst")).toMatch(/flex:\s*1/);
	});

	it("the thread's column and the steps follow the window's width (container queries), not the viewport", () => {
		expect(css).toMatch(/@container asstm \(max-width: 520px\)/);
		expect(css).not.toMatch(/@media \(max-width/);
	});
});
