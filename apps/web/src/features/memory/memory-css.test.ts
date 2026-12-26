import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// jsdom does not apply stylesheets, so the spacing the Memory screens depend on is pinned in the source.
const css = readFileSync(resolve(import.meta.dirname, "memory.css"), "utf8");

const timeline = readFileSync(
	resolve(import.meta.dirname, "timeline.css"),
	"utf8",
);

/** The body of the first rule whose selector list contains `selector`. */
function rule(selector: string, sheet = css): string | null {
	const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = new RegExp(
		`(?:^|[}\\s,])${escaped}\\s*(?:,[^{]*)?{([^}]*)}`,
		"m",
	).exec(sheet);
	return match?.[1] ?? null;
}

describe("timeline.css", () => {
	// a project's "Last 30 days": a label, a number and a line under it, side by side
	it("sets the numbers of a project apart from each other and from their labels", () => {
		expect(rule(".tl-stats", timeline)).toMatch(/display:\s*grid/);
		expect(rule(".tl-stats", timeline)).toMatch(/gap:\s*\d+px/);
		expect(rule(".tl-stats > div", timeline)).toMatch(
			/flex-direction:\s*column/,
		);
	});
});

describe("memory.css", () => {
	// the settings card "Running notes" and the window "Draw facts" have one right above or below the other
	it("leaves a gap between a banner and the text beside it", () => {
		expect(rule(".banner + .mm-p")).toMatch(/margin-top:\s*10px/);
		expect(rule(".mm-p + .banner")).toMatch(/margin-top:\s*10px/);
	});
});
