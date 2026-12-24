import { Icon } from "@/components/icons";
import type { GroupId } from "./groups";
import "./files.css";

/** The head of a group of places: it folds and opens its rows. */
export function GroupHead({
	id,
	title,
	open,
	onToggle,
}: {
	id: GroupId;
	title: string;
	open: boolean;
	onToggle: (id: GroupId, open: boolean) => void;
}) {
	return (
		<button
			type="button"
			className="fg-h"
			aria-expanded={open}
			data-nx-focus
			onClick={() => onToggle(id, !open)}
		>
			<Icon name={open ? "chevron-down" : "chevron-right"} size="xs" />
			<span className="nv-title">{title}</span>
		</button>
	);
}
