import { z } from "zod";

// The colours the owner can give a computer: this server, a box, a machine, a saved ssh server. A module of its own, so that the
// terminal's schemas can use them without the box protocol.
//
// A stored colour is the id of a named colour or `#rrggbb` (six lower-case hex digits), and nothing else: it is put into the page
// as the value of a CSS variable. A mark is drawn with `shownColor`, never with the stored value itself.

/** The 20 named colours, in picker order, with the value of each in the dark and in the light theme. */
export const NAMED_COLORS = [
	{ id: "red", name: "Red", dark: "#f87171", light: "#dc2626" },
	{ id: "rose", name: "Rose", dark: "#ff9fae", light: "#9f1239" },
	{ id: "pink", name: "Pink", dark: "#f472b6", light: "#db2777" },
	{ id: "magenta", name: "Magenta", dark: "#e056e0", light: "#a21caf" },
	{ id: "violet", name: "Violet", dark: "#a78bfa", light: "#7c3aed" },
	{ id: "indigo", name: "Indigo", dark: "#7c7cf0", light: "#3730a3" },
	{ id: "blue", name: "Blue", dark: "#5aa0ff", light: "#0b63e5" },
	{ id: "sky", name: "Sky", dark: "#7dd3fc", light: "#0284c7" },
	{ id: "teal", name: "Teal", dark: "#2dd4bf", light: "#0d9488" },
	{ id: "green", name: "Green", dark: "#4ade80", light: "#15a24a" },
	{ id: "lime", name: "Lime", dark: "#bef264", light: "#4d7c0f" },
	{ id: "yellow", name: "Yellow", dark: "#fde047", light: "#a18100" },
	{ id: "amber", name: "Amber", dark: "#fbbf24", light: "#d57405" },
	{ id: "orange", name: "Orange", dark: "#fb8c3c", light: "#bf5300" },
	{ id: "brown", name: "Brown", dark: "#b98a66", light: "#7c4a21" },
	{ id: "olive", name: "Olive", dark: "#a3a34a", light: "#5c5c0a" },
	{ id: "forest", name: "Forest", dark: "#3f9a52", light: "#14532d" },
	{ id: "navy", name: "Navy", dark: "#6d86c9", light: "#1e3a6e" },
	{ id: "sand", name: "Sand", dark: "#e8d3a6", light: "#857052" },
	{ id: "gray", name: "Gray", dark: "#9ca3af", light: "#6b7280" },
] as const;

export type ColorName = (typeof NAMED_COLORS)[number]["id"];
export const ColorName = z.enum(
	NAMED_COLORS.map((c) => c.id) as [ColorName, ...ColorName[]],
);

/** An own colour, as it is stored: `#rrggbb` in lower case. */
export type HexColor = `#${string}`;
export const HexColor = z
	.string()
	.regex(/^#[0-9a-f]{6}$/) as unknown as z.ZodType<HexColor, HexColor>;

/** A colour as it is stored and sent: a named one or an own one. Checked on every way in. */
export const Color = z.union(
	[ColorName, HexColor],
	"Pick a colour, or write it as #rrggbb",
);
export type Color = z.infer<typeof Color>;

/** The first eight names: what the pickers offer that do not show all colours yet. */
export const BOX_COLORS = [
	"blue",
	"green",
	"amber",
	"red",
	"violet",
	"teal",
	"pink",
	"gray",
] as const satisfies readonly ColorName[];
/** The colour of a box or a saved server: any `Color`. */
export const BoxColor = Color;
export type BoxColor = Color;

/** The colour this server is drawn with where it has to be told apart and the owner picked none. */
export const LOCAL_DEFAULT_COLOR: ColorName = "blue";

/** At most this many own colours are kept ("Your colours"). */
export const LOOK_CUSTOM_MAX = 24;
export const CustomColorInput = z.strictObject({ color: HexColor });
export type CustomColorInput = z.infer<typeof CustomColorInput>;

// ---- how a colour is shown ----
//
// A mark (dot, border, left line) needs 3:1 against the hardest surface of the theme. A named colour has a fixed value per theme
// that has it. An own colour that has it is shown as picked; else only its OKLCH lightness moves, just far enough (hue and chroma
// stay; chroma shrinks only if the screen cannot show it).

export type ColorTheme = "dark" | "light";
/** The hardest background a mark sits on, per theme (the hover row in dark, the title bar in light). */
export const COLOR_SURFACES: Record<ColorTheme, HexColor> = {
	dark: "#151515",
	light: "#f4f4f5",
};
export const MIN_CONTRAST = 3;

type Triple = [number, number, number];

const linearOf = (v: number): number =>
	v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
const gammaOf = (v: number): number =>
	v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
const linearRgb = (hex: string): Triple => {
	const at = (i: number) =>
		linearOf(Number.parseInt(hex.slice(i, i + 2), 16) / 255);
	return [at(1), at(3), at(5)];
};
const hexOf = (channels: number[]): HexColor =>
	`#${channels
		.map((v) =>
			Math.round(Math.min(1, Math.max(0, v)) * 255)
				.toString(16)
				.padStart(2, "0"),
		)
		.join("")}`;

const luminance = (hex: string): number => {
	const [r, g, b] = linearRgb(hex);
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/** The WCAG contrast of two `#rrggbb` colours, from 1 to 21. */
export function contrast(a: string, b: string): number {
	const x = luminance(a);
	const y = luminance(b);
	return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** `#rrggbb` to OKLCH: lightness, chroma, hue in degrees. */
function oklch(hex: string): Triple {
	const [r, g, b] = linearRgb(hex);
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
	const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
	const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
	return [
		L,
		Math.hypot(A, B),
		((Math.atan2(B, A) * 180) / Math.PI + 360) % 360,
	];
}

function oklchToLinear(L: number, C: number, H: number): Triple {
	const a = C * Math.cos((H * Math.PI) / 180);
	const b = C * Math.sin((H * Math.PI) / 180);
	const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
	return [
		4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
		-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
		-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
	];
}

/** OKLCH to `#rrggbb`; a colour outside the screen's range loses chroma until it fits. */
function fromOklch(L: number, C: number, H: number): HexColor {
	let c = C;
	let v = oklchToLinear(L, c, H);
	while (c > 0 && v.some((x) => x < -0.0005 || x > 1.0005)) {
		c -= 0.002;
		v = oklchToLinear(L, c, H);
	}
	return hexOf(v.map((x) => gammaOf(Math.min(1, Math.max(0, x)))));
}

/** The value a mark of this colour is drawn with in one theme: at least 3:1 against that theme's hardest surface. */
export function shownColor(color: Color, theme: ColorTheme): HexColor {
	const named = NAMED_COLORS.find((c) => c.id === color);
	if (named) return named[theme];
	const picked = color as HexColor;
	const surface = COLOR_SURFACES[theme];
	if (contrast(picked, surface) >= MIN_CONTRAST) return picked;
	const [L, C, H] = oklch(picked);
	let near = L;
	let far = theme === "dark" ? 1 : 0;
	for (let i = 0; i < 24; i++) {
		const mid = (near + far) / 2;
		if (contrast(fromOklch(mid, C, H), surface) >= MIN_CONTRAST) far = mid;
		else near = mid;
	}
	return fromOklch(far, C, H);
}
