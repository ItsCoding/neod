import { createContext, useContext } from "react";

/** What the vendored editor components need from the app around them. */
export type NoteEditorEnv = {
	/** The note whose attachments are uploaded; null when the editor runs without a note (tests, previews). */
	noteId: string | null;
	/** Shows a message to the person (the app wires its toasts; the default is silent). */
	notify: (message: string, kind: "error" | "info" | "success") => void;
};

export const NoteEditorContext = createContext<NoteEditorEnv>({
	noteId: null,
	notify: () => {},
});

export const useNoteEditorEnv = () => useContext(NoteEditorContext);
