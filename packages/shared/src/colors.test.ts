import { describe, expect, test } from "vitest";
import {
	BOX_COLORS,
	BoxColor,
	COLOR_SURFACES,
	Color,
	type ColorTheme,
	CustomColorInput,
	contrast,
	type HexColor,
	NAMED_COLORS,
	shownColor,
} from "./colors.js";

const THEMES: ColorTheme[] = ["dark", "light"];

describe("named colours", () => {
	test("20 of them, each at least 3:1 in both themes", () => {
		expect(NAMED_COLORS).toHaveLength(20);
		expect(new Set(NAMED_COLORS.map((c) => c.id)).size).toBe(20);
		for (const named of NAMED_COLORS)
			for (const theme of THEMES) {
				expect(shownColor(named.id, theme)).toBe(named[theme]);
				expect(
					contrast(named[theme], COLOR_SURFACES[theme]),
					`${named.id} ${theme}`,
				).toBeGreaterThanOrEqual(3);
			}
	});

	test("the eight of before stay valid, and green and amber are a shade darker in light", () => {
		for (const id of BOX_COLORS) expect(BoxColor.parse(id)).toBe(id);
		expect(shownColor("green", "light")).toBe("#15a24a");
		expect(shownColor("amber", "light")).toBe("#d57405");
	});
});

describe("own colours", () => {
	const HARD: [HexColor, Record<ColorTheme, HexColor>][] = [
		["#f8f8f6", { dark: "#f8f8f6", light: "#8e8d8c" }],
		["#0b0d14", { dark: "#5f626c", light: "#0b0d14" }],
		["#ffee00", { dark: "#ffee00", light: "#9a9002" }],
	];

	test.each(HARD)(
		"%s: as picked where it can be seen, else only as much lighter or darker as needed",
		(picked, shown) => {
			for (const theme of THEMES) {
				expect(shownColor(picked, theme)).toBe(shown[theme]);
				expect(
					contrast(shown[theme], COLOR_SURFACES[theme]),
				).toBeGreaterThanOrEqual(3);
			}
		},
	);

	test("every colour of a coarse cube reaches 3:1 in both themes", () => {
		const steps = ["00", "33", "66", "99", "cc", "ff"];
		for (const r of steps)
			for (const g of steps)
				for (const b of steps)
					for (const theme of THEMES)
						expect(
							contrast(
								shownColor(`#${r}${g}${b}`, theme),
								COLOR_SURFACES[theme],
							),
						).toBeGreaterThanOrEqual(3);
	});

	test("contrast of black on white is 21", () => {
		expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
	});
});

describe("the schema", () => {
	test("takes a named id and #rrggbb in lower case", () => {
		for (const ok of ["blue", "forest", "#000000", "#a1b2c3"])
			expect(Color.parse(ok)).toBe(ok);
		expect(CustomColorInput.parse({ color: "#a1b2c3" }).color).toBe("#a1b2c3");
		expect(CustomColorInput.safeParse({ color: "blue" }).success).toBe(false);
	});

	test.each([
		"red;",
		"#fff",
		"#GGGGGG",
		"#AABBCC",
		"#1234567",
		"#123456\n",
		" #123456",
		"url(x)",
		"url(https://example.com/x.png)",
		"var(--x)",
		"",
		"Blue",
	])("refuses %j", (bad) => {
		expect(Color.safeParse(bad).success).toBe(false);
	});
});
