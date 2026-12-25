import { createContext, useContext } from "react";

import type { CaughtUp, ToastAction } from "./turn-into-todo";

/** What the vendored editor components need from the app around them. */
export type NoteEditorEnv = {
	/** The note whose attachments are uploaded; null when the editor runs without a note (tests, previews). */
	noteId: string | null;
	/** Shows a message to the person (the app wires its toasts; the default is silent). */
	notify: (
		message: string,
		kind: "error" | "info" | "success",
		action?: ToastAction,
	) => void;
	/** The note's name: a to-do list made out of it is named after it when no heading is above the list. */
	title?: string;
	/** Brings the page in step with the server. */
	catchUp?: () => Promise<CaughtUp>;
	/** Whether the page was closed since. */
	left?: () => boolean;
};

export const NoteEditorContext = createContext<NoteEditorEnv>({
	noteId: null,
	notify: () => {},
	title: "",
	catchUp: async () => "offline",
});

export const useNoteEditorEnv = () => useContext(NoteEditorContext);
