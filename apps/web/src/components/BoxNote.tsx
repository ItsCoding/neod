import type { ReactNode } from "react";
import "@/components/box-chip.css";
import { Icon, type IconName } from "@/components/icons";

/** A grey note about an app on another box: what does not work there yet, or what it is not (backed up). */
export function BoxNote({
	icon = "info",
	children,
}: {
	icon?: IconName;
	children: ReactNode;
}) {
	return (
		<div className="bx-note">
			<Icon name={icon} />
			<span>{children}</span>
		</div>
	);
}
