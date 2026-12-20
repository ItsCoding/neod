import type { DiskNode } from "@neo/shared";
import { findNode, joinPath } from "./tree.js";

/** One path that differs between two scans of a root: allocated bytes before and after (0 where it did not exist). */
export interface DiskDelta {
	path: string;
	name: string;
	before: number;
	after: number;
	delta: number;
	status: "added" | "removed" | "changed";
}

const real = (node: DiskNode | undefined): DiskNode[] =>
	(node?.children ?? []).filter((c) => !c.other);

const bySize = (a: DiskDelta, b: DiskDelta): number =>
	Math.abs(b.delta) - Math.abs(a.delta) || (a.path < b.path ? -1 : 1);

function delta(
	path: string,
	name: string,
	before: DiskNode | undefined,
	after: DiskNode | undefined,
): DiskDelta | null {
	const b = before?.disk ?? 0;
	const a = after?.disk ?? 0;
	if (a === b) return null;
	return {
		path,
		name,
		before: b,
		after: a,
		delta: a - b,
		status:
			before === undefined
				? "added"
				: after === undefined
					? "removed"
					: "changed",
	};
}

/**
 * The children of the folder at `path` compared between an earlier scan `a` and a later one `b`, matched by name: a name in only
 * one of them is added or removed, one in both is changed (when its size is). Sorted by the size of the change. `other` nodes
 * are left out. A name that dropped below the pruning threshold in one scan reads as removed: that is what the tree can tell.
 */
export function compare(a: DiskNode, b: DiskNode, path: string): DiskDelta[] {
	const before = new Map(real(findNode(a, path)).map((c) => [c.name, c]));
	const after = new Map(real(findNode(b, path)).map((c) => [c.name, c]));
	const out: DiskDelta[] = [];
	for (const name of new Set([...before.keys(), ...after.keys()])) {
		const d = delta(
			joinPath(path, name),
			name,
			before.get(name),
			after.get(name),
		);
		if (d) out.push(d);
	}
	return out.sort(bySize);
}

/** Every node that differs, at every depth, with its full path (the whole tree: Home's growth warning reads it). */
export function compareDeep(a: DiskNode, b: DiskNode): DiskDelta[] {
	if (a.name !== b.name) return [];
	const out: DiskDelta[] = [];
	const visit = (
		path: string,
		name: string,
		before: DiskNode | undefined,
		after: DiskNode | undefined,
	) => {
		const d = delta(path, name, before, after);
		if (d) out.push(d);
		const left = new Map(real(before).map((c) => [c.name, c]));
		const right = new Map(real(after).map((c) => [c.name, c]));
		for (const child of new Set([...left.keys(), ...right.keys()]))
			visit(joinPath(path, child), child, left.get(child), right.get(child));
	};
	visit(a.name, a.name, a, b);
	return out.sort(bySize);
}
