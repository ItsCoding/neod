import { refusalMessage } from "@neo/shared";
import type { YjsProviderConfig } from "@platejs/yjs";
import { YjsPlugin } from "@platejs/yjs/react";
import type { Value } from "platejs";
import { Plate, type PlateEditor, usePlateEditor } from "platejs/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { RetryButton } from "@/components/ui/retry-button";
import { useAccess } from "@/features/access/useAccess";
import { useMemoryNote } from "@/features/memory/pages/context";
import { MemoryBelow } from "@/features/memory/pages/PageExtras";
import { PageGuard } from "@/features/notes/editor/ui/guard";
import type { CollabState, LiveState, NotesProvider } from "./collab";
import { NoteEditorContext, type NoteEditorEnv } from "./context";
import { type Peer, watchPeers } from "./peers";
import { NotesEditorKit } from "./plugins";
import { Outline } from "./ui/contents";
import { Editor, EditorContainer } from "./ui/editor";
import { MemoryBridge } from "./ui/memory-bridge";
import { RemoteCursors } from "./ui/remote-cursors";
import { TooltipProvider } from "./ui/tooltip";
import { useUndoStaysOutside } from "./undo-stays-outside";
import { useCopyPictures } from "./use-copy-pictures";
import {
	type Kept,
	type NoteDoc,
	type NoteDocOptions,
	useNoteDoc,
} from "./useNoteDoc";
import "./editor.css";
import type { PageNow } from "../versions/model";

export const EMPTY_VALUE: Value = [{ type: "p", children: [{ text: "" }] }];

/** Shown while the page is not in sync, and when it cannot be. Nothing while everything is fine. */
export function CollabBanner({
	state,
	onlyHere = false,
}: {
	state: CollabState;
	/** This browser would not store the copy of what is not sent. */
	onlyHere?: boolean;
}) {
	switch (state) {
		case "synced":
			return null;
		case "connecting":
			return <Banner kind="info">Connecting to the server…</Banner>;
		case "offline":
			return (
				<Banner kind="warn" title="Offline">
					{onlyHere
						? "This browser would not store your changes: they are only in this tab. Leave it open until the connection is back."
						: "Your changes are kept on this device and are sent when the connection is back, or when you open this page again."}
				</Banner>
			);
		case "no-access":
			return <NoAccessBanner />;
		case "gone":
			return (
				<Banner kind="error" title="This note is gone">
					It was moved to the trash or deleted, so it can no longer be edited
					here.
				</Banner>
			);
		case "signed-out":
			return (
				<Banner kind="error" title="You are signed out">
					{onlyHere
						? "Sign in again to keep editing. What was not sent yet is only in this tab."
						: "Sign in again to keep editing. What was not sent yet is kept on this device and is sent when you open this page again."}
				</Banner>
			);
		case "too-big":
			return (
				<Banner kind="error" title="This note is too large to sync">
					The server refused it. This can be one very large paste: copy what was
					not sent, reload the page, or split the note into smaller pages.
				</Banner>
			);
	}
}

/** The editable area. Copying from it takes the pictures along. */
function EditorSurface({
	fullWidth,
	onDrawn,
}: {
	fullWidth?: boolean;
	/** The editable area itself, once it is on the page: only then can it be focused. */
	onDrawn?: (editable: HTMLDivElement | null) => void;
}) {
	const copy = useCopyPictures();
	useUndoStaysOutside();
	// a note of Memory has parts above and under its text
	const memory = useMemoryNote();
	return (
		<EditorContainer
			className="notes-editor"
			data-memory={memory?.kind}
			{...copy}
		>
			<Outline />
			{memory ? <MemoryBridge /> : null}
			<Editor
				aria-label="Note text"
				data-width={fullWidth ? "full" : "normal"}
				ref={onDrawn}
			/>
			{memory ? <MemoryBelow /> : null}
		</EditorContainer>
	);
}

/**
 * Whether the keyboard is nowhere in particular, so that the cursor may be put into the page: not in something else that
 * a person went to while the page was loading.
 */
function nowhereElse(editable: HTMLElement): boolean {
	const active = document.activeElement;
	return !active || active === document.body || active.contains(editable);
}

const FINAL: readonly CollabState[] = [
	"gone",
	"signed-out",
	"too-big",
	"no-access",
];

/** The page's socket was closed by the access policy: the sentence of a refused call. */
function NoAccessBanner() {
	const network = useAccess()?.network;
	return (
		<Banner kind="error" title="Not available here">
			{network
				? refusalMessage("notes", network, "hidden")
				: "Notes are not available from this network."}
		</Banner>
	);
}

/** The editor of one note over a local document: no network. Used for previews and tests. */
export function LocalNoteEditor({
	value = EMPTY_VALUE,
	onChange,
	onReady,
	onHistory,
	env,
	readOnly,
	fullWidth,
}: {
	value?: Value;
	onChange?: (value: Value) => void;
	onReady?: (editor: PlateEditor) => void;
	onHistory?: () => void;
	env?: Partial<NoteEditorEnv>;
	readOnly?: boolean;
	fullWidth?: boolean;
}) {
	const editor = usePlateEditor({ plugins: NotesEditorKit, value });
	useEffect(() => onReady?.(editor), [editor, onReady]);
	const context = useMemo<NoteEditorEnv>(
		() => ({
			noteId: env?.noteId ?? null,
			notify: env?.notify ?? (() => {}),
			title: env?.title ?? "",
			catchUp: env?.catchUp ?? (async () => "offline"),
			left: env?.left,
		}),
		[env?.noteId, env?.notify, env?.title, env?.catchUp, env?.left],
	);
	return (
		<NoteEditorContext.Provider value={context}>
			<TooltipProvider delayDuration={300}>
				<PageGuard onHistory={onHistory}>
					<Plate
						editor={editor}
						onChange={({ value: next }) => onChange?.(next)}
						readOnly={readOnly}
					>
						<EditorSurface fullWidth={fullWidth} />
					</Plate>
				</PageGuard>
			</TooltipProvider>
		</NoteEditorContext.Provider>
	);
}

function CollabPlate({
	doc,
	readOnly,
	env,
	autoFocus,
	onPage,
	onHistory,
	onEditorReady,
	fullWidth,
}: {
	onPage?: (page: PageNow | null) => void;
	onHistory?: () => void;
	onEditorReady?: (editor: PlateEditor, keep: () => Kept) => void;
	doc: NoteDoc;
	fullWidth?: boolean;
	readOnly: boolean;
	env: NoteEditorEnv;
	/** Put the cursor in the page once it is ready (a page that was just made). */
	autoFocus?: boolean;
}) {
	const [ready, setReady] = useState(false);
	// Plate draws its editable on a later render than the one that setReady asks for, how much later is not known.
	const [editable, setEditable] = useState<HTMLDivElement | null>(null);
	const told = useRef<PlateEditor | null>(null);
	// Read when the page is ready, not when it re-renders: a page that is already open keeps the cursor where it is.
	const focusWhenReady = useRef(autoFocus);
	const listeners = useRef(new Set<() => void>());
	const tellPage = useRef(onPage);
	tellPage.current = onPage;
	const tellEditor = useRef(onEditorReady);
	tellEditor.current = onEditorReady;
	const editor = usePlateEditor(
		{
			plugins: [
				...NotesEditorKit,
				YjsPlugin.configure({
					render: { afterEditable: RemoteCursors },
					options: {
						ydoc: doc.ydoc,
						awareness: doc.awareness,
						cursors: { data: { name: doc.label, color: doc.color } },
						providers: [doc.provider as unknown as YjsProviderConfig],
					},
				}),
			],
			// The document comes from the socket; Plate must not seed its own.
			skipInitialization: true,
		},
		[doc],
	);

	useEffect(() => {
		const yjs = editor.getApi(YjsPlugin).yjs;
		let disposed = false;
		// `yjs.init` cannot be cancelled: it creates the providers, waits for the first sync and then binds the editor. React's
		// development double-mount (effect, cleanup, effect on the very same editor) would start two of them, and the stale
		// one would bind the editor a second time ("already connected") when its wait is over. The start is therefore put
		// one tick back, so the throwaway first mount never starts one.
		const start = setTimeout(() => {
			if (disposed) return;
			yjs
				.init({
					id: doc.noteId,
					value: EMPTY_VALUE,
					// Plate draws nothing while the editor has no content and does not always notice that init has filled it in
					// (it did not after React's double mount), so draw again explicitly.
					onReady: () => {
						if (disposed) return;
						setReady(true);
						tellPage.current?.({
							read: () => editor.children,
							subscribe: (listener) => {
								listeners.current.add(listener);
								return () => listeners.current.delete(listener);
							},
						});
					},
				})
				.catch((error: unknown) => {
					// An init that is still waiting when the note is closed ends on a destroyed document; nothing to report then.
					if (!disposed)
						console.error("Could not start the note editor", error);
				});
		}, 0);
		return () => {
			disposed = true;
			clearTimeout(start);
			tellPage.current?.(null);
			yjs.destroy();
			// Plate only destroys providers that are connected; one that is waiting to reconnect still has a timer.
			for (const provider of editor.getOption(YjsPlugin, "_providers")) {
				provider.destroy();
			}
		};
	}, [editor, doc]);

	// Once for an editor, when its page is in sync and on the screen.
	useEffect(() => {
		if (!ready || !editable || told.current === editor) return;
		told.current = editor;
		if (focusWhenReady.current && nowhereElse(editable))
			editor.tf.focus({ edge: "startEditor" });
		tellEditor.current?.(editor, () => {
			// What was just typed goes into the document now, not on the editor's next turn.
			(editor as unknown as { flushLocalChanges(): void }).flushLocalChanges();
			return doc.keep();
		});
	}, [ready, editable, editor, doc]);

	const context = useMemo<NoteEditorEnv>(
		() => ({
			...env,
			left: () => {
				const provider = editor.getOption(
					YjsPlugin,
					"_providers",
				)[0] as unknown as NotesProvider | undefined;
				return !provider || provider.isDestroyed;
			},
			catchUp: async () => {
				const provider = editor.getOption(
					YjsPlugin,
					"_providers",
				)[0] as unknown as NotesProvider | undefined;
				if (!provider) return "left";
				const caught = provider.isDestroyed ? false : await provider.catchUp();
				// (a page in the trash is closed by the app too: say which of the two it was)
				if (provider.state === "gone") return "gone";
				if (provider.isDestroyed) return "left";
				return caught ? "ok" : "offline";
			},
		}),
		[env, editor],
	);

	return (
		<NoteEditorContext.Provider value={context}>
			<TooltipProvider delayDuration={300}>
				<PageGuard onHistory={onHistory}>
					<Plate
						editor={editor}
						onValueChange={() => {
							for (const listener of listeners.current) listener();
						}}
						readOnly={readOnly}
					>
						<EditorSurface fullWidth={fullWidth} onDrawn={setEditable} />
					</Plate>
				</PageGuard>
			</TooltipProvider>
		</NoteEditorContext.Provider>
	);
}

/** The live editor of a page: Plate bound to the note's Yjs document over `/ws/notes/<id>`. */
export function NoteEditor({
	noteId,
	notify,
	title,
	onState,
	onLive,
	onPeers,
	onPage,
	onHistory,
	onEditorReady,
	autoFocus,
	fullWidth,
	readOnly,
	onUnsent,
	...options
}: {
	/** Nothing can be typed: who may only look. */
	readOnly?: boolean;
	/** Whether there is text that the server does not have yet. */
	onUnsent?: (unsent: boolean) => void;
	/** Told once, when the page is in sync and can be typed into. */
	onEditorReady?: (editor: PlateEditor, keep: () => Kept) => void;
	/** Told how to read the page as it is now (its version history compares with it). */
	onPage?: (page: PageNow | null) => void;
	/** Opens the page's earlier versions: offered when the page cannot be shown. */
	onHistory?: () => void;
	noteId: string;
	/** Put the cursor in the page once it is ready (a page that was just made). */
	autoFocus?: boolean;
	/** The text uses the whole width of the window. */
	fullWidth?: boolean;
	notify?: NoteEditorEnv["notify"];
	/** The note's name. */
	title?: string;
	/** Told of every connection state (the app's status line). */
	onState?: (state: CollabState) => void;
	/** The same for the status line, which also says when something typed is not confirmed. */
	onLive?: (state: LiveState) => void;
	/** Told who else is in the page now (the app's presence chips); an empty list when nobody is or the page is closed. */
	onPeers?: (peers: Peer[]) => void;
} & NoteDocOptions) {
	const {
		doc,
		state,
		timedOut,
		retry,
		unsent,
		onlyHere,
		noChanges,
		unconfirmed,
	} = useNoteDoc(noteId, { ...options, readOnly });
	const env = useMemo<NoteEditorEnv>(
		() => ({ noteId, notify: notify ?? (() => {}), title: title ?? "" }),
		[noteId, notify, title],
	);

	useEffect(() => {
		onState?.(state);
	}, [state, onState]);
	useEffect(() => {
		onLive?.(state === "synced" && unconfirmed ? "unconfirmed" : state);
	}, [state, unconfirmed, onLive]);

	const tellUnsent = useRef(onUnsent);
	tellUnsent.current = onUnsent;
	useEffect(() => {
		if (doc) tellUnsent.current?.(unsent);
	}, [doc, unsent]);

	useEffect(() => {
		if (!doc || !onPeers) return;
		const stop = watchPeers(doc.awareness, onPeers);
		return () => {
			stop();
			onPeers([]);
		};
	}, [doc, onPeers]);

	return (
		<div className="notes-editor-wrap">
			{timedOut ? (
				<Banner
					action={<RetryButton onClick={retry} />}
					kind="error"
					title="Could not connect to the server"
				>
					It did not answer within 15 seconds.{" "}
					{onlyHere
						? "What you type now is only in this tab and is sent when the connection is made."
						: "What you type now is kept on this device and is sent when the connection is made."}
				</Banner>
			) : (
				<CollabBanner onlyHere={onlyHere} state={state} />
			)}
			{noChanges && !readOnly ? (
				<Banner kind="warn" title="This page is read only for now">
					neod does not take changes from here: view only on this network, or an
					unlock has ended. What it has not taken is kept and goes in when the
					page may be changed again.
				</Banner>
			) : null}
			{doc ? (
				<CollabPlate
					autoFocus={autoFocus}
					doc={doc}
					env={env}
					fullWidth={fullWidth}
					key={doc.ydoc.guid}
					onEditorReady={onEditorReady}
					onPage={onPage}
					onHistory={onHistory}
					readOnly={readOnly || noChanges || FINAL.includes(state)}
				/>
			) : null}
		</div>
	);
}
