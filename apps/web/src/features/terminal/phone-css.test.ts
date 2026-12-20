import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// jsdom does not apply stylesheets, so the rules the phone Terminal depends on are pinned in the source.
const css = readFileSync(resolve(import.meta.dirname, "phone.css"), "utf8");

/** The body of the first rule whose selector list contains `selector`, inside the phone media query (indented one level). */
function rule(selector: string): string | null {
	const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = new RegExp(
		`(?:^|[}\\s,])${escaped}\\s*(?:,[^{]*)?{([^}]*)}`,
		"m",
	).exec(css);
	return match?.[1] ?? null;
}

describe("phone.css", () => {
	it("keeps the key bar above the soft keyboard: its bottom offset is the height the keyboard covers (--kb)", () => {
		const keys = rule(".trm-keys");
		expect(keys, "a .trm-keys rule").not.toBeNull();
		expect(keys).toMatch(/margin-bottom:\s*var\(--kb,\s*0px\)/);
	});

	it("drops the bottom safe-area padding of the key bar while the keyboard is up", () => {
		const up = rule(":root[data-keyboard] .trm-keys");
		expect(up, "a rule for the key bar with the keyboard up").not.toBeNull();
		expect(up).toMatch(/padding-bottom:\s*6px/);
	});

	it("fills the phone app with the session: no padding of the screen around it, the workspace takes the height", () => {
		expect(rule(".nx-scroll:has(> .trm-ws)")).toMatch(/padding:\s*0/);
		expect(rule(".nx-phone-app .trm-ws")).toMatch(/height:\s*100%/);
	});
});
