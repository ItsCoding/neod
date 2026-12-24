import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { useKeepMounted } from "@/lib/window";
import { deviceColor, getDeviceLabel } from "../device";
import {
	type Backoff,
	type CollabState,
	notesSocketUrl,
	registerNotesProvider,
	type SocketLike,
} from "./collab";

export type NoteDocOptions = {
	/** The device name shown to the others; defaults to this browser's. */
	label?: string;
	/** Tests pass a fake socket factory. */
	createSocket?: (url: string) => SocketLike;
	backoff?: Backoff;
	/**
	 * Keeps what is not sent yet outside this document, for one that is closed before the connection is back. Without it
	 * that text goes with the document.
	 */
	keep?: UnsentCopy;
	/** Overrides the derived `ws(s)://<panel>/ws/notes/<id>`. */
	url?: string;
};

export type UnsentCopy = {
	read(): Uint8Array | null;
	write(update: Uint8Array): void;
	clear(): void;
};

/** How long the editor waits for the first connection before it says so and offers "Try again" (design rule 6). */
export const CONNECT_TIMEOUT_MS = 15_000;

/** The Yjs document, awareness and the provider settings of one open note. */
export type NoteDoc = {
	noteId: string;
	ydoc: Y.Doc;
	awareness: Awareness;
	label: string;
	color: string;
	provider: { type: "notes"; options: Record<string, unknown> };
};

/**
 * Owns the Yjs document and awareness of a note for as long as the component is mounted, and the connection state for the
 * banner. The document is created in an effect and destroyed in its cleanup, so React's development double-mount builds a
 * fresh one instead of reusing a destroyed one; `doc` is null for the first render.
 */
export function useNoteDoc(noteId: string, options: NoteDocOptions = {}) {
	const [state, setState] = useState<CollabState>("connecting");
	const [doc, setDoc] = useState<NoteDoc | null>(null);
	const [attempt, setAttempt] = useState(0);
	const [timedOut, setTimedOut] = useState(false);
	/**
	 * What was typed into the document that is being replaced ("Try again", a changed device name): the next document of the same
	 * note starts from it, so text typed while the first connection hung is not lost. The server merges it on the next sync.
	 */
	const carry = useRef<{ noteId: string; update: Uint8Array } | null>(null);
	/** Something was changed here since the last sync. */
	const [edited, setEdited] = useState(false);
	const { createSocket, backoff, url } = options;
	const keep = useRef(options.keep);
	keep.current = options.keep;
	const label = options.label ?? getDeviceLabel();

	// biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` builds a new document and connection ("Try again")
	useEffect(() => {
		registerNotesProvider();
		const ydoc = new Y.Doc();
		if (carry.current?.noteId === noteId)
			Y.applyUpdate(ydoc, carry.current.update);
		else setEdited(false);
		carry.current = null;
		const kept = keep.current?.read();
		if (kept) {
			Y.applyUpdate(ydoc, kept);
			setEdited(true);
		}
		let synced = false;
		let own = kept !== null && kept !== undefined;
		const hold = () => keep.current?.write(Y.encodeStateAsUpdate(ydoc));
		// an edit of this page, not what came from the server or from the document before
		ydoc.on("update", (_update, _origin, _doc, transaction) => {
			if (!transaction.local) return;
			own = true;
			setEdited(true);
			if (!synced) hold();
		});
		const awareness = new Awareness(ydoc);
		setState("connecting");
		setDoc({
			noteId,
			ydoc,
			awareness,
			label,
			color: deviceColor(label),
			provider: {
				type: "notes",
				options: {
					url: url ?? notesSocketUrl(noteId),
					onState: (next: CollabState) => {
						setState(next);
						synced = next === "synced";
						if (!synced) {
							if (own) hold();
							return;
						}
						setEdited(false);
						// After the answer to the server's own question, which carries what it lacks.
						setTimeout(() => {
							if (!synced) return;
							own = false;
							keep.current?.clear();
						}, 0);
					},
					createSocket,
					backoff,
				},
			},
		});
		return () => {
			setDoc(null);
			carry.current = { noteId, update: Y.encodeStateAsUpdate(ydoc) };
			awareness.destroy();
			ydoc.destroy();
		};
	}, [noteId, label, url, createSocket, backoff, attempt]);

	// A connection that is still being made after 15 s is reported; one that never opens leaves the state at "connecting".
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new attempt starts the wait again
	useEffect(() => {
		if (state !== "connecting") {
			setTimedOut(false);
			return;
		}
		const timer = setTimeout(() => setTimedOut(true), CONNECT_TIMEOUT_MS);
		return () => clearTimeout(timer);
	}, [state, attempt]);

	// Without a synced connection, what was typed exists only in this document.
	const unsent = edited && state !== "synced";
	useKeepMounted(unsent);

	const retry = useCallback(() => {
		setTimedOut(false);
		setAttempt((n) => n + 1);
	}, []);

	return useMemo(
		() => ({ doc, state, timedOut, retry, unsent }),
		[doc, state, timedOut, retry, unsent],
	);
}
