import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// jsdom does not apply stylesheets, so the spacing the Memory screens depend on is pinned in the source.
const css = readFileSync(resolve(import.meta.dirname, "memory.css"), "utf8");

/** The body of the first rule whose selector list contains `selector`. */
function rule(selector: string): string | null {
	const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = new RegExp(
		`(?:^|[}\\s,])${escaped}\\s*(?:,[^{]*)?{([^}]*)}`,
		"m",
	).exec(css);
	return match?.[1] ?? null;
}

describe("memory.css", () => {
	// the settings card "Running notes" and the window "Draw facts" have one right above or below the other
	it("leaves a gap between a banner and the text beside it", () => {
		expect(rule(".banner + .mm-p")).toMatch(/margin-top:\s*10px/);
		expect(rule(".mm-p + .banner")).toMatch(/margin-top:\s*10px/);
	});
});
