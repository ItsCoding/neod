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
import {
	createAsker,
	createKeeper,
	currentPlace,
	type KeptFor,
	sendKept,
	stopSender,
	type Vector,
	watchUnsent,
} from "./unsent";

export type NoteDocOptions = {
	/** The device name shown to the others; defaults to this browser's. */
	label?: string;
	/** Tests pass a fake socket factory. */
	createSocket?: (url: string) => SocketLike;
	backoff?: Backoff;
	/** The database entry whose page this is: the database then sends what is left of it. */
	belongsTo?: KeptFor;
	/** Nothing is typed here: copies kept on this device are neither applied nor sent. */
	readOnly?: boolean;
	/** Overrides the derived `ws(s)://<panel>/ws/notes/<id>`. */
	url?: string;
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
	/** Takes over text that was just typed into the document for its owner. */
	keep(): Kept;
};

export type Kept = {
	/** It is stored in this browser until the server holds it. */
	stored: boolean;
	/** Calls `then` once the server holds it. */
	onHeld(then: () => void): void;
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
	const carry = useRef<{
		noteId: string;
		update: Uint8Array;
		pending: boolean;
		held: Vector;
	} | null>(null);
	/** Something was changed here since the last sync. */
	const [edited, setEdited] = useState(false);
	/** This browser would not store the copy of what is not sent. */
	const [onlyHere, setOnlyHere] = useState(false);
	const { createSocket, backoff, url, readOnly = false } = options;
	const belongsTo = useRef(options.belongsTo);
	belongsTo.current = options.belongsTo;
	const label = options.label ?? getDeviceLabel();

	// biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` builds a new document and connection ("Try again")
	useEffect(() => {
		registerNotesProvider();
		const ydoc = new Y.Doc();
		const before = carry.current?.noteId === noteId ? carry.current : null;
		if (before) Y.applyUpdate(ydoc, before.update);
		else setEdited(false);
		carry.current = null;
		stopSender(noteId);
		setOnlyHere(false);
		const keeper = createKeeper(ydoc, noteId, {
			belongsTo: belongsTo.current,
			held: before?.held,
			onStored: (stored) => setOnlyHere(!stored),
		});
		// what the document before held and the server does not
		if (!readOnly && before?.pending) keeper.typed();
		let synced = false;
		let ask = () => {};
		const asker = createAsker(
			() => ask(),
			() => synced && keeper.pending,
		);
		// an edit of this page, not what came from the server or from the document before
		// What the server sends before the page is in sync may take away what was typed here and is not there yet.
		let after: (() => void) | undefined;
		ydoc.on("beforeTransaction", (transaction: Y.Transaction) => {
			after =
				!synced && !transaction.local && !readOnly
					? keeper.watchLoss()
					: undefined;
		});
		ydoc.on("afterTransaction", () => {
			after?.();
			after = undefined;
		});
		ydoc.on("update", (_update, _origin, _doc, transaction) => {
			if (!transaction.local || readOnly) return;
			setEdited(true);
			keeper.typed();
			if (synced) asker.soon();
		});
		window.addEventListener("pagehide", keeper.flush);
		// Which Notes this is may be read after the page is in: what waits for it goes in then.
		let place = currentPlace();
		const unwatch = watchUnsent(() => {
			if (place === currentPlace()) return;
			place = currentPlace();
			if (synced && !readOnly && keeper.load()) {
				setEdited(true);
				asker.soon();
			}
		});
		const awareness = new Awareness(ydoc);
		setState("connecting");
		setDoc({
			noteId,
			ydoc,
			awareness,
			label,
			color: deviceColor(label),
			keep: () => ({ stored: keeper.store(), onHeld: keeper.onHeld }),
			provider: {
				type: "notes",
				options: {
					url: url ?? notesSocketUrl(noteId),
					onState: (next: CollabState) => {
						setState(next);
						synced = next === "synced";
						if (!synced) {
							asker.stop();
							if (next === "too-big") keeper.refused();
							else keeper.flush();
							return;
						}
						setEdited(false);
						// What was left from before, by this tab or another, goes in now that the page and the server's state are
						// here.
						if (!readOnly && keeper.load()) setEdited(true);
						if (keeper.pending) asker.soon();
					},
					serverHas: keeper.serverHas,
					connected: (question: () => void) => {
						ask = question;
					},
					onHeld: () => {
						asker.stop();
						keeper.confirmed();
					},
					createSocket,
					backoff,
				},
			},
		});
		return () => {
			setDoc(null);
			carry.current = {
				noteId,
				update: Y.encodeStateAsUpdate(ydoc),
				pending: keeper.pending,
				held: keeper.held,
			};
			asker.stop();
			unwatch();
			window.removeEventListener("pagehide", keeper.flush);
			keeper.flush();
			// Closed before the server said it has it: sent without the editor.
			if (keeper.pending && !readOnly)
				sendKept(noteId, { createSocket, backoff, url });
			awareness.destroy();
			ydoc.destroy();
		};
	}, [noteId, label, url, createSocket, backoff, attempt, readOnly]);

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
	// Kept on the device, it is safe to leave; only when that failed the window holds on to it.
	useKeepMounted(unsent && onlyHere);

	const retry = useCallback(() => {
		setTimedOut(false);
		setAttempt((n) => n + 1);
	}, []);

	return useMemo(
		() => ({ doc, state, timedOut, retry, unsent, onlyHere }),
		[doc, state, timedOut, retry, unsent, onlyHere],
	);
}
