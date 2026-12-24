// The shape of the notes tree as the sidebar needs it. The server sends one flat list (every note, trashed ones included,
// siblings in order); everything here is pure.
import type { NoteNode } from "@neo/shared";

export type TreeItem = { node: NoteNode; children: TreeItem[] };

export type Row = {
	node: NoteNode;
	depth: number;
	hasChildren: boolean;
	expanded: boolean;
	/** 0-based position among the live siblings and how many there are. */
	position: number;
	siblings: number;
};

const bySort = (a: NoteNode, b: NoteNode) =>
	a.sort - b.sort || a.createdAt - b.createdAt;

/** The page of a database's entry: part of its database, so not listed as a page of its own. */
export const iconOfNote = (node: NoteNode) =>
	node.kind === "folder" ? "folder" : node.database ? "table" : "file-text";

export const isListed = (node: NoteNode) => node.entryOf === undefined;

/** The live notes (not in the trash) as a forest, siblings ordered by `sort`. */
export function buildTree(nodes: readonly NoteNode[]): TreeItem[] {
	const live = nodes.filter((n) => n.trashedAt === null && isListed(n));
	const children = new Map<string | null, NoteNode[]>();
	for (const node of live) {
		const list = children.get(node.parentId) ?? [];
		list.push(node);
		children.set(node.parentId, list);
	}
	const make = (parent: string | null): TreeItem[] =>
		(children.get(parent) ?? [])
			.sort(bySort)
			.map((node) => ({ node, children: make(node.id) }));
	return make(null);
}

/** The visible rows, depth first; the children of a folder only when it is expanded. */
export function flatten(
	items: readonly TreeItem[],
	expanded: ReadonlySet<string>,
): Row[] {
	const rows: Row[] = [];
	const walk = (list: readonly TreeItem[], depth: number) => {
		list.forEach((item, position) => {
			const open = item.node.kind === "folder" && expanded.has(item.node.id);
			rows.push({
				node: item.node,
				depth,
				hasChildren: item.children.length > 0,
				expanded: open,
				position,
				siblings: list.length,
			});
			if (open) walk(item.children, depth + 1);
		});
	};
	walk(items, 0);
	return rows;
}

export const byId = (nodes: readonly NoteNode[]) =>
	new Map(nodes.map((n) => [n.id, n]));

/** The folders above a note, outermost first. */
export function ancestorsOf(
	nodes: readonly NoteNode[],
	id: string,
): NoteNode[] {
	const map = byId(nodes);
	const out: NoteNode[] = [];
	for (let at = map.get(id)?.parentId; at; at = map.get(at)?.parentId) {
		const parent = map.get(at);
		if (!parent || out.length > 64) break;
		out.unshift(parent);
	}
	return out;
}

/** `Folder / Sub / Page`, for search results and the header. */
export function pathLabel(nodes: readonly NoteNode[], id: string): string {
	const node = byId(nodes).get(id);
	if (!node) return "";
	return [...ancestorsOf(nodes, id), node].map((n) => n.title).join(" / ");
}

/** Whether `id` is `ancestorId` or lies below it. */
export function isWithin(
	nodes: readonly NoteNode[],
	id: string,
	ancestorId: string,
): boolean {
	if (id === ancestorId) return true;
	return ancestorsOf(nodes, id).some((n) => n.id === ancestorId);
}

/** The live folders a note may be moved into: not itself, nothing below it, not its current parent. */
export function moveTargets(
	nodes: readonly NoteNode[],
	id: string,
): NoteNode[] {
	const self = byId(nodes).get(id);
	return nodes
		.filter(
			(n) =>
				n.kind === "folder" &&
				n.trashedAt === null &&
				!isWithin(nodes, n.id, id) &&
				n.id !== self?.parentId,
		)
		.sort((a, b) =>
			pathLabel(nodes, a.id).localeCompare(pathLabel(nodes, b.id)),
		);
}

/**
 * The `index` for `notes.move`: the position among the destination's siblings *without* the moved note. `before` is the
 * sibling it should stand in front of; null puts it last.
 */
export function dropIndex(
	nodes: readonly NoteNode[],
	movedId: string,
	parentId: string | null,
	before: string | null,
): number {
	const siblings = nodes
		.filter(
			(n) =>
				n.trashedAt === null && n.parentId === parentId && n.id !== movedId,
		)
		.sort(bySort);
	if (before === null) return siblings.length;
	const at = siblings.findIndex((n) => n.id === before);
	return at < 0 ? siblings.length : at;
}

/**
 * What the Trash view lists: the notes that were trashed on their own or as the top of a trashed folder (their parent is
 * live or was trashed at another time). What lies below a trashed folder comes back with it.
 */
export function trashRoots(nodes: readonly NoteNode[]): NoteNode[] {
	const map = byId(nodes);
	return nodes
		.filter((n) => {
			if (n.trashedAt === null || !isListed(n)) return false;
			const parent = n.parentId ? map.get(n.parentId) : undefined;
			return !(parent && parent.trashedAt === n.trashedAt);
		})
		.sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0));
}

/** How many notes lie inside a trashed folder (itself excluded). */
export function trashedBelow(
	nodes: readonly NoteNode[],
	root: NoteNode,
): number {
	return nodes.filter(
		(n) =>
			n.id !== root.id &&
			isListed(n) &&
			n.trashedAt === root.trashedAt &&
			isWithin(nodes, n.id, root.id),
	).length;
}

/** Every tag of the live notes with how many notes carry it, most used first. */
export function allTags(
	nodes: readonly NoteNode[],
): { tag: string; count: number }[] {
	const counts = new Map<string, number>();
	for (const n of nodes) {
		if (n.trashedAt !== null) continue;
		for (const tag of n.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
	}
	return [...counts]
		.map(([tag, count]) => ({ tag, count }))
		.sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}
