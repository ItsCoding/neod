// What the mentions and cards of the open pages are drawn from: one feed of neod's things and one look at the tree of pages,
// however many of them there are.
import type { NoteNode } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useMemo } from "react";
import { treeKey, useNotesApi } from "../queries";
import { ThingsProvider } from "../things/react";

/** The pages by id; null until the tree is there, or where there is none. */
const PagesContext = createContext<ReadonlyMap<string, NoteNode> | null>(null);

export const usePages = () => useContext(PagesContext);

/** Whether this editor is in the Notes app, where neod can be asked things (a bare editor has no queries). */
const InNotesContext = createContext(false);

export const useInNotes = () => useContext(InNotesContext);

function PagesProvider({ children }: { children: ReactNode }) {
	const api = useNotesApi();
	// The app keeps the tree current; nothing more is asked for the mentions.
	const tree = useQuery({
		queryKey: treeKey,
		queryFn: () => api.tree(),
		staleTime: 30_000,
		refetchOnWindowFocus: false,
	}).data;
	const pages = useMemo(
		() => (tree ? new Map(tree.map((node) => [node.id, node])) : null),
		[tree],
	);
	return (
		<PagesContext.Provider value={pages}>{children}</PagesContext.Provider>
	);
}

export function NotesLiveScope({
	online,
	children,
}: {
	online: boolean;
	children: ReactNode;
}) {
	return (
		<InNotesContext.Provider value={true}>
			<ThingsProvider online={online}>
				<PagesProvider>{children}</PagesProvider>
			</ThingsProvider>
		</InNotesContext.Provider>
	);
}
