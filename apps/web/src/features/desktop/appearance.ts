import type { AccentId, WallpaperChoice, WallpaperPresetId } from "@neo/shared";
import type { CSSProperties } from "react";
import type { Theme } from "@/lib/theme";
import { wallpaperUrl } from "./wallpaper";

// How the preferences look (spec 9.8): the accent colours and the wallpapers. Both are plain data, applied as inline style
// on the desktop root only; the classic view keeps the tokens of `styles/tokens.css`.

type Rgb = [number, number, number];
type AccentColour = { hex: string; rgb: Rgb; on: string };

/** One colour per theme. `neo` is the token set itself and sets nothing. */
const ACCENTS: Record<
	Exclude<AccentId, "neo">,
	{ dark: AccentColour; light: AccentColour }
> = {
	violet: {
		dark: { hex: "#a78bfa", rgb: [167, 139, 250], on: "#1b1033" },
		light: { hex: "#6d3fe0", rgb: [109, 63, 224], on: "#ffffff" },
	},
	pink: {
		dark: { hex: "#f472b6", rgb: [244, 114, 182], on: "#3b0a24" },
		light: { hex: "#c91f74", rgb: [201, 31, 116], on: "#ffffff" },
	},
	orange: {
		dark: { hex: "#fb923c", rgb: [251, 146, 60], on: "#2e1503" },
		light: { hex: "#b84f08", rgb: [184, 79, 8], on: "#ffffff" },
	},
	green: {
		dark: { hex: "#34d399", rgb: [52, 211, 153], on: "#052e1c" },
		light: { hex: "#0b7a52", rgb: [11, 122, 82], on: "#ffffff" },
	},
	teal: {
		dark: { hex: "#2dd4bf", rgb: [45, 212, 191], on: "#042f2a" },
		light: { hex: "#0b7a71", rgb: [11, 122, 113], on: "#ffffff" },
	},
	graphite: {
		dark: { hex: "#a1a1aa", rgb: [161, 161, 170], on: "#111111" },
		light: { hex: "#52525b", rgb: [82, 82, 91], on: "#ffffff" },
	},
};

export const ACCENT_LABELS: Record<AccentId, string> = {
	neo: "neod blue",
	violet: "Violet",
	pink: "Pink",
	orange: "Orange",
	green: "Green",
	teal: "Teal",
	graphite: "Graphite",
};

/** The colour of an accent in a theme, for swatches. `neo` reads the live token. */
export function accentSwatch(accent: AccentId, theme: Theme): string {
	if (accent === "neo") return "var(--accent)";
	return ACCENTS[accent][theme].hex;
}

/** The `--accent*` overrides for the desktop root; none for `neo`. */
export function accentStyle(accent: AccentId, theme: Theme): CSSProperties {
	if (accent === "neo") return {};
	const { hex, rgb, on } = ACCENTS[accent][theme];
	const [r, g, b] = rgb;
	const dark = theme === "dark";
	return {
		"--accent": hex,
		"--accent-rgb": `${r}, ${g}, ${b}`,
		"--accent-soft": `rgba(${r}, ${g}, ${b}, ${dark ? 0.14 : 0.09})`,
		"--accent-line": `rgba(${r}, ${g}, ${b}, ${dark ? 0.4 : 0.35})`,
		"--on-accent": on,
	} as CSSProperties;
}

/** Background of each preset per theme. `neo` is the stylesheet's own (it follows the accent). */
const PRESETS: Record<
	Exclude<WallpaperPresetId, "neo">,
	{ dark: string; light: string }
> = {
	aurora: {
		dark: "radial-gradient(900px 600px at 20% 15%, rgba(45,212,191,.28), transparent 60%), radial-gradient(800px 600px at 85% 80%, rgba(139,92,246,.30), transparent 60%), linear-gradient(160deg, #06121a, #0a0f1f 60%, #05060d)",
		light:
			"radial-gradient(900px 600px at 20% 15%, rgba(45,212,191,.35), transparent 60%), radial-gradient(800px 600px at 85% 80%, rgba(167,139,250,.38), transparent 60%), linear-gradient(160deg, #eefaf8, #f1effc 60%, #f8f8fb)",
	},
	dusk: {
		dark: "radial-gradient(1000px 650px at 80% 10%, rgba(244,114,182,.26), transparent 60%), radial-gradient(900px 600px at 10% 90%, rgba(251,146,60,.20), transparent 60%), linear-gradient(170deg, #1a0f24, #120a1b 60%, #0a0610)",
		light:
			"radial-gradient(1000px 650px at 80% 10%, rgba(244,114,182,.35), transparent 60%), radial-gradient(900px 600px at 10% 90%, rgba(251,146,60,.30), transparent 60%), linear-gradient(170deg, #fdf0f6, #fbf1ec 60%, #f9f7fa)",
	},
	forest: {
		dark: "radial-gradient(900px 600px at 15% 20%, rgba(52,211,153,.22), transparent 60%), radial-gradient(900px 600px at 85% 85%, rgba(34,120,80,.28), transparent 60%), linear-gradient(165deg, #07140f, #08100d 60%, #040806)",
		light:
			"radial-gradient(900px 600px at 15% 20%, rgba(52,211,153,.32), transparent 60%), radial-gradient(900px 600px at 85% 85%, rgba(110,200,150,.30), transparent 60%), linear-gradient(165deg, #eefaf3, #f1f8f4 60%, #f8faf9)",
	},
	graphite: {
		dark: "radial-gradient(900px 600px at 70% 20%, rgba(161,161,170,.14), transparent 60%), linear-gradient(160deg, #1a1a1d, #101012 60%, #09090a)",
		light:
			"radial-gradient(900px 600px at 70% 20%, rgba(82,82,91,.12), transparent 60%), linear-gradient(160deg, #f1f1f3, #e9e9ec 60%, #e2e2e6)",
	},
};

export const WALLPAPER_LABELS: Record<WallpaperPresetId, string> = {
	neo: "neod",
	aurora: "Aurora",
	dusk: "Dusk",
	forest: "Forest",
	graphite: "Graphite",
};

/** The CSS `background` of a preset (empty for `neo`: the stylesheet draws it). */
export function presetBackground(id: WallpaperPresetId, theme: Theme): string {
	return id === "neo" ? "" : PRESETS[id][theme];
}

/** Inline style of the wallpaper layer. */
export function wallpaperStyle(
	choice: WallpaperChoice,
	theme: Theme,
): CSSProperties {
	if (choice.kind === "custom") {
		return {
			background: `center / cover no-repeat url("${wallpaperUrl(choice.hash)}"), var(--bg)`,
		};
	}
	const background = presetBackground(choice.id, theme);
	return background ? { background } : {};
}
