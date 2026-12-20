import type { DiskNode } from "@neo/shared";

// Helpers over a pruned size tree. The root node is named by the root's path (`/srv`, `/`, `/mnt/neo/media`); every other
// node by its own name, so a path is the root's path and the names below it.

/** `/a` + `b` = `/a/b`; the root `/` + `b` = `/b`. */
export const joinPath = (parent: string, name: string): string =>
	parent === "/" ? `/${name}` : `${parent}/${name}`;

/**
 * The node at an absolute path, or undefined when the path is outside the tree or is not in it. An `other` node is never a
 * path: it stands for many entries that were pruned.
 */
export function findNode(tree: DiskNode, path: string): DiskNode | undefined {
	if (path === tree.name) return tree;
	const prefix = tree.name === "/" ? "/" : `${tree.name}/`;
	if (!path.startsWith(prefix)) return undefined;
	let node = tree;
	for (const segment of path.slice(prefix.length).split("/")) {
		if (segment === "") return undefined;
		const next = node.children?.find((c) => !c.other && c.name === segment);
		if (!next) return undefined;
		node = next;
	}
	return node;
}

/** The node with `depth` levels of children below it (the deeper ones are cut off). */
export function levels(node: DiskNode, depth: number): DiskNode {
	const { children, ...rest } = node;
	if (!children || depth <= 0) return { ...rest };
	return { ...rest, children: children.map((c) => levels(c, depth - 1)) };
}

/** The node with its children one level down, each of them without its own children. */
export function oneLevel(node: DiskNode): DiskNode {
	const { children, ...rest } = node;
	if (!children) return { ...rest };
	return {
		...rest,
		children: children.map(({ children: _deeper, ...child }) => ({
			...child,
		})),
	};
}
