import type { NoteNode } from "@neo/shared";

/** The pages that are not in the trash, newest edit first (folders are places, not notes). */
export function livePages(nodes: readonly NoteNode[]): NoteNode[] {
	return nodes
		.filter((n) => n.kind === "page" && n.trashedAt === null)
		.sort((a, b) => b.updatedAt - a.updatedAt);
}
