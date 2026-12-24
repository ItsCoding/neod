import type { NoteNode } from "@neo/shared";

/**
 * The pages that are not in the trash, newest edit first (folders are places, not notes). A database and the pages of its
 * entries are no notes here.
 */
export function livePages(nodes: readonly NoteNode[]): NoteNode[] {
	return nodes
		.filter(
			(n) =>
				n.kind === "page" &&
				n.trashedAt === null &&
				!n.database &&
				n.entryOf === undefined,
		)
		.sort((a, b) => b.updatedAt - a.updatedAt);
}
