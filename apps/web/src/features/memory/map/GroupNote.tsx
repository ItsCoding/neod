import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { plural } from "../model";
import { counts, type MapIndex, nameOf } from "./model";

/** What a grouped map says about itself, with the way out of an open group. */
export function GroupNote({
	index,
	open,
	onClose,
}: {
	index: MapIndex;
	open: readonly string[];
	onClose: () => void;
}): ReactNode {
	if (!index.map.grouped) return null;
	const projects = open.filter((id) => id.startsWith("g_"));
	const last = projects.at(-1)?.slice(2);
	if (!last)
		return (
			<span>
				{plural(counts(index.map).items, "item")}, so they are grouped by
				project. Open a group to see inside.
			</span>
		);
	const project = index.byId.get(last) ?? index.byId.get(`g_${last}`);
	return (
		<>
			<span>
				{projects.length > 1 ? (
					`${projects.length} groups are open`
				) : (
					<>
						<bdi>{project ? nameOf(project) : "No project"}</bdi> is open
					</>
				)}
			</span>
			<Button size="sm" onClick={onClose}>
				{projects.length > 1 ? "Close groups" : "Close group"}
			</Button>
		</>
	);
}
