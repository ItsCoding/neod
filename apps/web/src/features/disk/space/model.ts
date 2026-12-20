import type { DiskDelta, DiskNode } from "@neo/shared";
import { formatSize, sizeText } from "../format";
import { joinPath } from "./layout";

/** One item of the folder on screen: shared by the treemap, the sunburst and the list. */
export type Entry = {
	key: string;
	name: string;
	/** The item's path; null for an `other` node (many entries pruned into one: it cannot be opened). */
	path: string | null;
	node: DiskNode;
	/** The change since the scan chosen for comparison; undefined when there is none or the size did not change. */
	delta?: DiskDelta;
};

/** The children of a folder, largest first, with the change of each since the compared scan. */
export function entriesOf(
	node: DiskNode,
	path: string,
	deltas: readonly DiskDelta[] | undefined,
): Entry[] {
	const byPath = new Map((deltas ?? []).map((d) => [d.path, d]));
	return [...(node.children ?? [])]
		.sort((a, b) => b.disk - a.disk)
		.map((child, index) => {
			const childPath = child.other ? null : joinPath(path, child.name);
			const delta = childPath ? byPath.get(childPath) : undefined;
			return {
				key: childPath ?? `other:${path}:${index}`,
				name: child.name,
				path: childPath,
				node: child,
				...(delta ? { delta } : {}),
			};
		});
}

/** What a chart says to a screen reader: the folder, its size and its biggest items; the list holds the rest. */
export function chartSummary(
	kind: "Treemap" | "Sunburst",
	path: string,
	node: DiskNode,
	entries: readonly Entry[],
): string {
	const top = entries
		.slice(0, 5)
		.map((e) => `${e.name} ${formatSize(e.node.disk)}`)
		.join(", ");
	return `${kind} of ${path}, ${sizeText(node.disk, node.size)}${top ? `. Biggest: ${top}` : ""}. The list below has every item.`;
}
