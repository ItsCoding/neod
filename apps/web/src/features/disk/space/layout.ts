import type { DiskNode } from "@neo/shared";

// The pure geometry of the Space view's charts: a squarified treemap, the arcs of a sunburst, and the paths of a scan. No
// React, no DOM, so the maths is tested on its own (layout.test.ts).

export type Rect = { x: number; y: number; w: number; h: number };
export type Cell = { key: string; rect: Rect };

/** The worst aspect ratio (>= 1) of a row of areas laid along a side of length `side`. */
function worst(row: number[], side: number): number {
	const sum = row.reduce((s, a) => s + a, 0);
	const max = Math.max(...row);
	const min = Math.min(...row);
	return Math.max(
		(side * side * max) / (sum * sum),
		(sum * sum) / (side * side * min),
	);
}

/**
 * Squarified treemap (Bruls, Huizing, van Wijk): the cells have areas proportional to `value`, fill `bounds` and do not
 * overlap. The largest item comes first, items of equal value keep their order, and an item with no size gets no cell.
 */
export function squarify(
	items: readonly { key: string; value: number }[],
	bounds: Rect,
): Cell[] {
	const sorted = items
		.map((item, index) => ({ ...item, index }))
		.filter((item) => item.value > 0)
		.sort((a, b) => b.value - a.value || a.index - b.index);
	if (sorted.length === 0 || bounds.w <= 0 || bounds.h <= 0) return [];
	const total = sorted.reduce((s, item) => s + item.value, 0);
	const scale = (bounds.w * bounds.h) / total;
	const areas = sorted.map((item) => item.value * scale);
	const cells: Cell[] = [];
	let free: Rect = { ...bounds };
	let at = 0;
	while (at < sorted.length) {
		const side = Math.min(free.w, free.h);
		let end = at + 1;
		let row = [areas[at] as number];
		while (end < sorted.length) {
			const next = [...row, areas[end] as number];
			if (worst(next, side) > worst(row, side)) break;
			row = next;
			end += 1;
		}
		const sum = row.reduce((s, a) => s + a, 0);
		const horizontal = free.w >= free.h; // the row is a column on the left, else a strip on top
		const thickness = sum / side;
		let offset = 0;
		for (const [i, area] of row.entries()) {
			const length = area / thickness;
			const item = sorted[at + i] as { key: string };
			cells.push({
				key: item.key,
				rect: horizontal
					? { x: free.x, y: free.y + offset, w: thickness, h: length }
					: { x: free.x + offset, y: free.y, w: length, h: thickness },
			});
			offset += length;
		}
		free = horizontal
			? { x: free.x + thickness, y: free.y, w: free.w - thickness, h: free.h }
			: { x: free.x, y: free.y + thickness, w: free.w, h: free.h - thickness };
		at = end;
	}
	return cells;
}

/** One ring segment of the sunburst. Angles are radians clockwise from twelve o'clock. */
export type Arc = {
	ring: number;
	a0: number;
	a1: number;
	node: DiskNode;
	/** The folder's path; null for an `other` node (it stands for many entries and cannot be opened). */
	path: string | null;
	/** The path of the arc one ring in, or the root's. */
	parent: string;
};

/** Arcs thinner than this (half a degree) are not drawn. */
const MIN_ANGLE = (0.5 * Math.PI) / 180;

/** `/a` + `b` = `/a/b`; the root `/` + `b` = `/b`. */
export const joinPath = (parent: string, name: string): string =>
	parent === "/" ? `/${name}` : `${parent}/${name}`;

/**
 * The arcs of `root` (whose path is `rootPath`) for rings 1..`rings`: the children of the root on ring 1, theirs on ring 2 and
 * so on. An arc spans the share of its parent's angle that its size is of the parent's size. Parents come before children.
 */
export function sunburst(
	root: DiskNode,
	rootPath: string,
	rings: number,
): Arc[] {
	const out: Arc[] = [];
	if (root.disk <= 0) return out;
	const visit = (
		node: DiskNode,
		path: string,
		a0: number,
		a1: number,
		ring: number,
	) => {
		if (ring > rings || !node.children || node.disk <= 0) return;
		const span = a1 - a0;
		let at = a0;
		for (const child of node.children) {
			if (child.disk <= 0) continue;
			const width = (child.disk / node.disk) * span;
			const start = at;
			at += width;
			if (width < MIN_ANGLE) continue;
			const childPath = child.other ? null : joinPath(path, child.name);
			out.push({
				ring,
				a0: start,
				a1: start + width,
				node: child,
				path: childPath,
				parent: path,
			});
			if (childPath) visit(child, childPath, start, start + width, ring + 1);
		}
	};
	visit(root, rootPath, 0, Math.PI * 2, 1);
	return out;
}

const num = (value: number): string =>
	String(Math.round(value * 100) / 100).replace(/^-0$/, "0");
const point = (cx: number, cy: number, r: number, angle: number): string =>
	`${num(cx + r * Math.sin(angle))} ${num(cy - r * Math.cos(angle))}`;

/** The SVG path of an annular sector between radii `r0` and `r1` and angles `a0` and `a1` (a full turn is a full ring). */
export function arcPath(
	cx: number,
	cy: number,
	r0: number,
	r1: number,
	a0: number,
	a1: number,
): string {
	if (a1 - a0 >= Math.PI * 2 - 1e-6) {
		const mid = a0 + Math.PI;
		return [
			`M${point(cx, cy, r1, a0)}`,
			`A${num(r1)} ${num(r1)} 0 0 1 ${point(cx, cy, r1, mid)}`,
			`A${num(r1)} ${num(r1)} 0 0 1 ${point(cx, cy, r1, a0)}`,
			`M${point(cx, cy, r0, a0)}`,
			`A${num(r0)} ${num(r0)} 0 0 0 ${point(cx, cy, r0, mid)}`,
			`A${num(r0)} ${num(r0)} 0 0 0 ${point(cx, cy, r0, a0)}`,
			"Z",
		].join("");
	}
	const large = a1 - a0 > Math.PI ? 1 : 0;
	return [
		`M${point(cx, cy, r1, a0)}`,
		`A${num(r1)} ${num(r1)} 0 ${large} 1 ${point(cx, cy, r1, a1)}`,
		`L${point(cx, cy, r0, a1)}`,
		`A${num(r0)} ${num(r0)} 0 ${large} 0 ${point(cx, cy, r0, a0)}`,
		"Z",
	].join("");
}

/** The folders from the root of a scan down to `path`, each with its own path. A path outside the root is just the root. */
export function breadcrumbs(
	root: string,
	path: string,
): { name: string; path: string }[] {
	const out = [{ name: root, path: root }];
	const prefix = root === "/" ? "/" : `${root}/`;
	if (path === root || !path.startsWith(prefix)) return out;
	let at = root;
	for (const name of path.slice(prefix.length).split("/")) {
		if (name === "") continue;
		at = joinPath(at, name);
		out.push({ name, path: at });
	}
	return out;
}

/** The folder that holds `path` (`/` for a top level name and for the root itself). */
export function parentPath(path: string): string {
	const at = path.lastIndexOf("/");
	return at <= 0 ? "/" : path.slice(0, at);
}

/** One rectangle of the nested treemap. Parents come before the cells inside them. */
export type NestedCell = {
	key: string;
	/** The item's path; null for the cell that stands for many small items. */
	path: string | null;
	node: DiskNode;
	/** 1 for an item of the folder on screen, 2 for what is inside it, and so on. */
	level: number;
	rect: Rect;
	/** A folder with its own items drawn inside it (the top strip of `rect` is its header). */
	group: boolean;
	/** The path of the folder this cell is inside (the root's path for level 1). */
	parentKey: string;
	/** The size of that folder, for "share of its parent". */
	parentDisk: number;
	/** Index of the level 1 item this cell belongs to; its colour. -1 for a merge of small items. */
	top: number;
	/** Set on the cell of the small items that were put together: how many entries it stands for. */
	merged?: number;
};

export interface NestedOptions {
	/** How many levels are drawn (the node must hold as many; a folder at the last level is one cell). */
	levels: number;
	/** The strip for a group's name and size (default 18). */
	header?: number;
	/** The gap inside a group around its items (default 2). */
	pad?: number;
	/** A cell smaller than this (in the units of `bounds`) is put into "N smaller items" (default 28 by 16). */
	minW?: number;
	minH?: number;
	/** A folder is drawn as a group only when it is at least this big (default 60 by header + 26). */
	minGroupW?: number;
	minGroupH?: number;
}

const entriesOfOther = (node: DiskNode): number => node.other?.count ?? 1;

/**
 * The treemap of `root` with `levels` levels at once, like SpaceSniffer: each folder that has items is a group (a header and
 * its items inside), and the cells too small to see (below `minW` by `minH`) are one "N smaller items" cell per folder. Sizes are
 * in the units of `bounds` (pixels, when the caller measured them), so the thresholds mean pixels.
 */
export function nestedTreemap(
	root: DiskNode,
	rootPath: string,
	bounds: Rect,
	options: NestedOptions,
): NestedCell[] {
	const header = options.header ?? 18;
	const pad = options.pad ?? 2;
	const minW = options.minW ?? 28;
	const minH = options.minH ?? 16;
	const minGroupW = options.minGroupW ?? 60;
	const minGroupH = options.minGroupH ?? header + 26;
	const out: NestedCell[] = [];

	const fill = (
		node: DiskNode,
		path: string,
		rect: Rect,
		level: number,
		top: number | null,
	) => {
		const kids = [...(node.children ?? [])]
			.filter((c) => c.disk > 0)
			.sort((a, b) => b.disk - a.disk);
		if (kids.length === 0) return;
		type Item = {
			key: string;
			value: number;
			node: DiskNode;
			index: number;
			merged?: number;
		};
		let items: Item[] = kids.map((node, index) => ({
			key: node.other ? `other:${path}:${index}` : joinPath(path, node.name),
			value: node.disk,
			node,
			index,
		}));
		let cells = squarify(items, rect);
		for (let round = 0; round < 3; round++) {
			const tiny = new Set(
				cells
					.filter((c) => c.rect.w < minW || c.rect.h < minH)
					.map((c) => c.key),
			);
			if (tiny.size < 2) break;
			// an "N smaller items" cell from an earlier round joins the new one: there is one per folder
			const gone = items.filter(
				(i) => tiny.has(i.key) || i.key === `smaller:${path}`,
			);
			const count = gone.reduce((s, i) => s + entriesOfOther(i.node), 0);
			const disk = gone.reduce((s, i) => s + i.node.disk, 0);
			const size = gone.reduce((s, i) => s + i.node.size, 0);
			items = [
				...items.filter((i) => !tiny.has(i.key) && i.key !== `smaller:${path}`),
				{
					key: `smaller:${path}`,
					value: disk,
					index: -1,
					merged: count,
					node: {
						name: `${count} smaller ${count === 1 ? "item" : "items"}`,
						disk,
						size,
						dir: false,
						other: { count },
					},
				},
			];
			cells = squarify(items, rect);
		}
		const byKey = new Map(items.map((i) => [i.key, i]));
		for (const cell of cells) {
			const item = byKey.get(cell.key);
			if (!item) continue;
			const childPath = item.node.other ? null : joinPath(path, item.node.name);
			const colour = top ?? item.index;
			const nest =
				childPath !== null &&
				item.node.dir &&
				(item.node.children?.length ?? 0) > 0 &&
				level < options.levels &&
				cell.rect.w >= minGroupW &&
				cell.rect.h >= minGroupH;
			out.push({
				key: item.key,
				path: childPath,
				node: item.node,
				level,
				rect: cell.rect,
				group: nest,
				parentKey: path,
				parentDisk: node.disk,
				top: item.merged !== undefined ? -1 : colour,
				...(item.merged !== undefined ? { merged: item.merged } : {}),
			});
			if (nest && childPath !== null) {
				const inner: Rect = {
					x: cell.rect.x + pad,
					y: cell.rect.y + header,
					w: cell.rect.w - 2 * pad,
					h: cell.rect.h - header - pad,
				};
				if (inner.w > 0 && inner.h > 0)
					fill(item.node, childPath, inner, level + 1, colour);
			}
		}
	};
	fill(root, rootPath, bounds, 1, null);
	return out;
}

/**
 * How many files and folders a folder holds, as far as the scan's tree shows it: its items, theirs, and an `other` node as the
 * entries it stands for. A lower bound: what the scan pruned below the levels it kept is not in the tree. Null for a file and
 * for an `other` node.
 */
export function entriesBelow(node: DiskNode): number | null {
	if (!node.dir) return null;
	let count = 0;
	const todo: DiskNode[] = [node];
	for (let n = todo.pop(); n !== undefined; n = todo.pop())
		for (const child of n.children ?? []) {
			if (child.other) count += child.other.count;
			else {
				count += 1;
				if (child.dir) todo.push(child);
			}
		}
	return count;
}
