import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { onceAllowedMore } from "@/lib/allowed-more";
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
	type KeptFor,
	type Known,
	sendKept,
	setNoChanges,
	stopSender,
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

/** How long typed text may stay unconfirmed before the status line says so, and how often it is asked for meanwhile. */
const LATE_MS = 5_000;
const BEAT_MS = 2_000;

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
		held: Known;
	} | null>(null);
	/** Something was changed here since the last sync. */
	const [edited, setEdited] = useState(false);
	/** This browser would not store the copy of what is not sent. */
	const [onlyHere, setOnlyHere] = useState(false);
	/** Something typed was not confirmed in time. */
	const [late, setLate] = useState(false);
	/** The server drops this page's changes, and whether some are waiting for that to end. */
	const [dropped, setDropped] = useState<"kept" | "nothing" | null>(null);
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
		let noChanges = false;
		const asker = createAsker(
			() => ask(),
			() => synced && (keeper.pending || noChanges),
		);
		// Typing puts the asker off again and again: this asks while it goes on, and says when no confirmation comes.
		let lateTimer: ReturnType<typeof setTimeout> | undefined;
		let beat: ReturnType<typeof setInterval> | undefined;
		const settle = () => {
			clearTimeout(lateTimer);
			clearInterval(beat);
			lateTimer = undefined;
			setLate(false);
		};
		const watch = () => {
			if (lateTimer !== undefined || noChanges) return;
			lateTimer = setTimeout(() => setLate(true), LATE_MS);
			beat = setInterval(() => ask(), BEAT_MS);
		};
		const access = (may: boolean) => {
			noChanges = !may;
			if (noChanges) {
				settle();
				keeper.flush();
				asker.soon();
			}
			setNoChanges(noteId, noChanges);
			setDropped(may ? null : keeper.pending ? "kept" : "nothing");
		};
		// an edit of this page, not what came from the server or from the document before
		// What the server sends may take away what was typed here and it has not confirmed. Each check belongs to its
		// transaction: the editor's binding opens one of its own while it applies what came.
		const checks = new WeakMap<Y.Transaction, () => void>();
		ydoc.on("beforeTransaction", (transaction: Y.Transaction) => {
			if (transaction.local || readOnly) return;
			const check = keeper.watchLoss(synced);
			if (check) checks.set(transaction, check);
		});
		ydoc.on("afterTransaction", (transaction: Y.Transaction) => {
			checks.get(transaction)?.();
		});
		ydoc.on("update", (_update, _origin, _doc, transaction) => {
			if (!transaction.local || readOnly) return;
			setEdited(true);
			keeper.typed();
			if (synced) {
				asker.soon();
				watch();
			}
		});
		window.addEventListener("pagehide", keeper.flush);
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
							settle();
							access(true);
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
						settle();
						if (!noChanges) asker.stop();
						keeper.confirmed();
					},
					onAnswer: (newer: boolean) => {
						settle();
						if (newer && keeper.pending) watch();
					},
					onAccess: access,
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
			settle();
			setNoChanges(noteId, false);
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

	// Refused by the access policy: connected anew, with what was typed, once this network may do more.
	useEffect(() => {
		if (state !== "no-access") return;
		return onceAllowedMore(retry, { onReturn: true });
	}, [state, retry]);

	return useMemo(
		() => ({
			doc,
			state,
			timedOut,
			retry,
			unsent,
			onlyHere,
			noChanges: dropped !== null,
			unconfirmed: late || dropped === "kept",
		}),
		[doc, state, timedOut, retry, unsent, onlyHere, late, dropped],
	);
}
