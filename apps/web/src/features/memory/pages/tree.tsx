// The Memory section in the tree of Notes: which folder it is, which pages have something to look at, and what its folder
// shows when it is open.

import { type ReactNode, useMemo } from "react";
import { useFeatures } from "@/lib/features";
import { AllPages } from "./AllPages";
import { usePageList, useSection } from "./queries";
import "./pages.css";

export interface MemoryTree {
	/** The folder "Memory". */
	root: string;
	/** What neod keeps in place: that folder, "Projects", "Topics" and "Rules for writing". The server refuses too. */
	fixed: ReadonlySet<string>;
	/** The notes of pages with something to look at. */
	open: ReadonlySet<string>;
}

/** Null while neod has no Memory section, or Memory is switched off. */
export function useMemoryTree(): MemoryTree | null {
	const on = useFeatures()?.includes("memory") ?? false;
	const section = useSection(on).data;
	const list = usePageList(on).data;
	return useMemo(
		() =>
			section
				? {
						root: section.root,
						fixed: new Set([
							section.root,
							section.projects,
							section.topics,
							section.rules,
						]),
						open: new Set(list?.filter((p) => p.open > 0).map((p) => p.noteId)),
					}
				: null,
		[section, list],
	);
}

/** What the folder shows: the list of all pages for "Memory" itself, the usual for any other. */
export function MemoryFolder({
	id,
	children,
}: {
	id: string;
	children: ReactNode;
}) {
	const tree = useMemoryTree();
	if (tree?.root !== id) return children;
	return (
		<div className="mp-folder">
			<AllPages />
		</div>
	);
}
