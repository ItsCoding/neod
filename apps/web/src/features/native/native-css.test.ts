import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// jsdom does not apply stylesheets, so the rules that carry an accessibility promise are pinned in the source.
const css = readFileSync(resolve(import.meta.dirname, "native.css"), "utf8");

/** The body of the first rule whose selector list contains `selector`. */
function rule(selector: string): string | null {
	const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = new RegExp(
		`(?:^|[}\\s,])${escaped}\\s*(?:,[^{]*)?{([^}]*)}`,
		"m",
	).exec(css);
	return match?.[1] ?? null;
}

describe("native.css", () => {
	it("the library search shows a focus ring when its field has focus (the field itself has no outline)", () => {
		expect(rule(".nx-lib-search input")).toMatch(/outline:\s*0/);
		const ring = rule(".nx-lib-search:focus-within");
		expect(ring, "a :focus-within rule on .nx-lib-search").not.toBeNull();
		expect(ring).toMatch(/outline:\s*2px solid var\(--accent\)/);
	});
});
