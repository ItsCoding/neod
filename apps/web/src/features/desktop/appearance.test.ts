import { ACCENT_IDS, WALLPAPER_PRESET_IDS } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	ACCENT_LABELS,
	accentStyle,
	presetBackground,
	WALLPAPER_LABELS,
	wallpaperStyle,
} from "./appearance";
import { fitWithin, wallpaperUrl } from "./wallpaper";

describe("accents", () => {
	it("neod overrides nothing, every other accent overrides the five accent tokens in both themes", () => {
		expect(accentStyle("neo", "dark")).toEqual({});
		expect(accentStyle("neo", "light")).toEqual({});
		for (const id of ACCENT_IDS.filter((a) => a !== "neo")) {
			for (const theme of ["dark", "light"] as const) {
				const style = accentStyle(id, theme) as Record<string, string>;
				expect(Object.keys(style).sort(), `${id} ${theme}`).toEqual([
					"--accent",
					"--accent-line",
					"--accent-rgb",
					"--accent-soft",
					"--on-accent",
				]);
				expect(style["--accent"]).toMatch(/^#[0-9a-f]{6}$/);
				expect(style["--accent-rgb"]).toMatch(/^\d+, \d+, \d+$/);
			}
		}
	});

	it("the light and the dark value of an accent differ (each is tuned for its background)", () => {
		for (const id of ACCENT_IDS.filter((a) => a !== "neo"))
			expect(accentStyle(id, "dark")).not.toEqual(accentStyle(id, "light"));
	});

	it("every accent and wallpaper has a label", () => {
		for (const id of ACCENT_IDS) expect(ACCENT_LABELS[id]).toBeTruthy();
		for (const id of WALLPAPER_PRESET_IDS)
			expect(WALLPAPER_LABELS[id]).toBeTruthy();
	});
});

describe("wallpapers", () => {
	it("neod is the stylesheet's; every other preset is a gradient per theme", () => {
		expect(presetBackground("neo", "dark")).toBe("");
		expect(wallpaperStyle({ kind: "preset", id: "neo" }, "dark")).toEqual({});
		for (const id of WALLPAPER_PRESET_IDS.filter((p) => p !== "neo")) {
			expect(presetBackground(id, "dark")).toContain("gradient");
			expect(presetBackground(id, "light")).toContain("gradient");
			expect(presetBackground(id, "dark")).not.toBe(
				presetBackground(id, "light"),
			);
		}
	});

	it("a custom wallpaper is a cover-sized image fetched from the server by hash", () => {
		const hash = "e".repeat(64);
		expect(wallpaperUrl(hash)).toBe(`/desktop/wallpaper/${hash}`);
		const style = wallpaperStyle({ kind: "custom", hash }, "light");
		expect(style.background).toBe(
			`center / cover no-repeat url("/desktop/wallpaper/${hash}"), var(--bg)`,
		);
	});
});

describe("fitWithin", () => {
	it("shrinks the longest side to the limit and keeps the proportions", () => {
		expect(fitWithin(7680, 4320, 3840)).toEqual({ width: 3840, height: 2160 });
		expect(fitWithin(4320, 7680, 3840)).toEqual({ width: 2160, height: 3840 });
	});

	it("never enlarges, and never returns 0", () => {
		expect(fitWithin(800, 600, 3840)).toEqual({ width: 800, height: 600 });
		expect(fitWithin(100000, 1, 3840)).toEqual({ width: 3840, height: 1 });
	});
});
