import { PROJECT } from "./project.js";

// The neod logo: the symbol (an arch with a plug) and its lettering. The shapes are the owner's, written once here: the
// panel draws them as React (`apps/web/src/components/brand.tsx`), a page that is written as a string takes `logoSvg`.
// Sources: `docs/brand/`.

export const LOGO_VIEW_BOX = "0 0 224 64";

export const LOGO_SYMBOL =
	"M0 48V23A17 17 0 0 1 17 6H47A17 17 0 0 1 64 23V48Q64 54 58 54H52V36H41V28H23V36H12V54H6Q0 54 0 48Z";

/** The plug inside the symbol, the one part with a colour of its own. */
export const LOGO_PLUG = {
	x: 17,
	y: 41,
	width: 30,
	height: 22,
	rx: 4,
} as const;

/** Where the lettering stands beside the symbol. */
export const LOGO_LETTERS_AT = "translate(75 1)";

export const LOGO_LETTERS: readonly string[] = [
	"M0 53V36A17 17 0 0 1 34 36V53Q34 54 33 54H25Q24 54 24 53V36A7 7 0 0 0 10 36V53Q10 54 9 54H1Q0 54 0 53Z",
	"M47 39C48.7 46 56.9 48 62 42Q62.4 41.5 63 41.8L69.5 45.6C63 57 45 58 38.5 44C32.5 31 42.6 19 54.5 19C66 19 73.5 28 72 38Q71.8 39 71 39ZM47.5 32.5H62C60 25 50 25 47.5 32.5Z",
	"M92.5 19A17.75 17.75 0 1 1 92.5 54.5A17.75 17.75 0 1 1 92.5 19ZM92.5 29A7.75 7.75 0 1 1 92.5 44.5A7.75 7.75 0 1 1 92.5 29Z",
	"M138 21V9Q138 8 139 8H147Q148 8 148 9V37C148 47 140 54.5 130.3 54.5A17.75 17.75 0 1 1 138 21ZM130.3 29A7.75 7.75 0 1 1 130.3 44.5A7.75 7.75 0 1 1 130.3 29Z",
];

/** The dark parts and the plug on a light and on a dark page. */
export const LOGO_COLORS = {
	light: { ink: "#191a20", plug: "#7132ef" },
	dark: { ink: "#fafbff", plug: "#8846ff" },
} as const;

/** Both schemes, with the dark one for a browser that has no `light-dark()`, as the pages that show it do. */
const scheme = (property: string, light: string, dark: string) =>
	`${property}:${dark};${property}:light-dark(${light},${dark})`;

/**
 * The logo as an SVG inside a page: nothing is requested, and colour is in style attributes only, so that a policy without
 * style elements shows it. It holds no braces: a page that Caddy answers with may hold none.
 */
export function logoSvg(height: number): string {
	const { light, dark } = LOGO_COLORS;
	const { x, y, width, height: tall, rx } = LOGO_PLUG;
	const letters = LOGO_LETTERS.map((d) => `<path d="${d}"/>`).join("");
	return [
		`<svg viewBox="${LOGO_VIEW_BOX}" width="${Math.round((height * 224) / 64)}" height="${height}" role="img" aria-label="${PROJECT.name}" style="${scheme("color", light.ink, dark.ink)}">`,
		`<title>${PROJECT.name}</title>`,
		`<path fill="currentColor" d="${LOGO_SYMBOL}"/>`,
		`<rect x="${x}" y="${y}" width="${width}" height="${tall}" rx="${rx}" style="${scheme("fill", light.plug, dark.plug)}"/>`,
		`<g transform="${LOGO_LETTERS_AT}" fill="currentColor" fill-rule="evenodd">${letters}</g>`,
		"</svg>",
	].join("");
}
