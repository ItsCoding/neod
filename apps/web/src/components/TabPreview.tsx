import type { Color } from "@neo/shared";
import { colourMark } from "@/components/colour";
import { Icon, type IconName } from "@/components/icons";

/** An open Terminal tab as it will look in a colour. A picture only: nothing in it can be used. */
export function TabPreview({
	color,
	icon,
	name,
}: {
	color: Color | undefined;
	icon: IconName;
	name: string;
}) {
	return (
		<span className="bx-ptab" {...colourMark(color)}>
			<Icon name={icon} size="sm" />
			<span className="truncate">{name}</span>
			<i />
		</span>
	);
}
