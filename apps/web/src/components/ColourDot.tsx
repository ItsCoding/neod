import type { Color } from "@neo/shared";
import { colourMark } from "@/components/colour";

/** The dot in a colour the owner picked, in front of a name. Nothing without a colour. */
export function ColourDot({ color }: { color: Color | null | undefined }) {
	if (!color) return null;
	return (
		<i className="bx-dot bx-lead" {...colourMark(color)} aria-hidden="true" />
	);
}
