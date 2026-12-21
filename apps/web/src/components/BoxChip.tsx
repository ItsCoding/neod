import type { BoxColor } from "@neo/shared";
import clsx from "clsx";
import { Icon } from "@/components/icons";
import "./box-chip.css";

/**
 * A box as a name with its colour: the one mark every list that names a box uses (Settings > Boxes now, the Machines and Docker
 * lists later). The colour is the owner's own pick and sits on the dot only, never on the text.
 */
export function BoxChip({
	name,
	color,
	large,
}: {
	name: string;
	color: BoxColor;
	large?: boolean;
}) {
	return (
		<span className={clsx("bx-chip", large && "is-lg")} data-c={color}>
			{name}
		</span>
	);
}

/** The square tile of a box on its card: its colour, a server icon for this box and a box icon for another one. */
export function BoxTile({
	color,
	local,
	small,
	dashed,
}: {
	color: BoxColor;
	local?: boolean;
	small?: boolean;
	dashed?: boolean;
}) {
	return (
		<span
			className={clsx("bx-tile", small && "is-sm", dashed && "is-dashed")}
			data-c={color}
			aria-hidden="true"
		>
			<Icon name={local ? "server" : "box"} />
		</span>
	);
}
