import type { MemoryPageView } from "@neo/shared";
import { createContext, useContext } from "react";

// What the editor and the parts around it know about the note that is open, where it belongs to Memory. Null for every
// other note. It reads nothing itself, so the editor's tests can hand it a page.

export type MemoryNote =
	| {
			kind: "page";
			/** Undefined while it is read: a reference shows nothing until then. */
			view: MemoryPageView | undefined;
			/** "My sentence is right". */
			right(flag: string): void;
			/** The references of the document are others than they were: what the server says of the page is read again. */
			changed(): void;
			historyOpen: boolean;
			setHistory(open: boolean): void;
	  }
	/** The owner's rules for writing. */
	| { kind: "rules" };

export type MemoryPageNote = Extract<MemoryNote, { kind: "page" }>;

export const MemoryNoteContext = createContext<MemoryNote | null>(null);
export const useMemoryNote = () => useContext(MemoryNoteContext);
