import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Vitest stubs CSS imports (even `?raw`), so read the files themselves.
const features = resolve(__dirname, "..");
const css = (path: string) => readFileSync(resolve(features, path), "utf8");

/** The stylesheets of Activity, Overview, Processes and Connectivity: what a window's width lays out. */
const SHEETS = [
	"activity/activity.css",
	"activity/hardware/hardware.css",
	"home/home.css",
	"processes/processes.css",
	"connectivity/connectivity.css",
] as const;

describe("the compact layouts follow the width of the app, not the screen's", () => {
	it.each(SHEETS)(
		"%s has no width rule on the viewport (a @media on width)",
		(path) => {
			expect(css(path)).not.toMatch(/@media[^{]*\((min|max)-width/);
		},
	);

	it.each(SHEETS)(
		"%s keeps its compact rules as container rules of the app frame",
		(path) => {
			expect(css(path)).toMatch(/@container app \((min|max)-width/);
		},
	);

	it("a frame under 640 px (the compact layout of the shell) stacks the Activity sections", () => {
		expect(css("activity/activity.css")).toMatch(
			/@container app \(max-width: 639\.98px\)[\s\S]*\.act-tiles[\s\S]*\.act-charts/,
		);
		expect(css("activity/activity.css")).toMatch(
			/@container app \(max-width: \d+(\.\d+)?px\)\s*\{\s*\.act-grid/,
		);
	});

	it("Hardware keeps one column of cores and two columns of numbers in a compact frame", () => {
		expect(css("activity/hardware/hardware.css")).toMatch(
			/@container app \(max-width: 639\.98px\)[\s\S]*\.hw-cores/,
		);
		expect(css("activity/hardware/hardware.css")).toMatch(
			/\.hw-stats[\s\S]*repeat\(2,/,
		);
	});

	it("Connectivity puts the list of checks beside the chart only in a wide frame", () => {
		expect(css("connectivity/connectivity.css")).toMatch(
			/@container app \(min-width: \d+px\)\s*\{\s*\.cn-split/,
		);
	});
});
