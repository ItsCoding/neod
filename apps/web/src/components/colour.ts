import { type Color, shownColor } from "@neo/shared";
import type { CSSProperties } from "react";
import "./box-chip.css";

/**
 * The one way anything is marked with a colour the owner picked: spread it on the element. `--bx` is then the colour as shown in
 * the theme in use (`box-chip.css`), and the CSS of a dot, a tile or a border reads that. Only shown colours go into the page,
 * and only as the values of CSS variables. No colour: nothing is added.
 */
export function colourMark(color: Color | null | undefined) {
	if (!color) return undefined;
	return {
		"data-colour": "",
		style: {
			"--c-dark": shownColor(color, "dark"),
			"--c-light": shownColor(color, "light"),
		} as CSSProperties,
	};
}
