import { lazy, Suspense } from "react";
import { Skeleton } from "@/components/ui/empty";
import type { CollabState, LiveState } from "./editor/collab";
import type { NoteEditorEnv } from "./editor/context";
import type { Peer } from "./editor/peers";
import type { PageNow } from "./versions/model";

// The editor (Plate, Yjs and the vendored components) is its own chunk: it is fetched when a page is opened, not with the app.
const NoteEditor = lazy(() =>
	import("./editor/Editor").then((module) => ({ default: module.NoteEditor })),
);

export type LazyNoteEditorProps = {
	noteId: string;
	notify: NoteEditorEnv["notify"];
	/** The note's name. */
	title?: string;
	onState?: (state: CollabState) => void;
	/** For the status line, which also says when something typed is not confirmed. */
	onLive?: (state: LiveState) => void;
	onPeers?: (peers: Peer[]) => void;
	/** Told how to read the page as it is now, once it is there; null when it is closed. */
	onPage?: (page: PageNow | null) => void;
	/** Opens the page's earlier versions: offered when the page cannot be shown. */
	onHistory?: () => void;
	/** The name this device shows to the others (default: the one remembered in this browser). */
	label?: string;
	/** Put the cursor in the page once it is ready (a page that was just made). */
	autoFocus?: boolean;
	/** Told once, when the page is in sync and can be typed into. */
	onEditorReady?: (
		editor: import("platejs/react").PlateEditor,
		keep: () => import("./editor/useNoteDoc").Kept,
	) => void;
	/** Nothing can be typed: who may only look. */
	readOnly?: boolean;
	/** Whether there is text that the server does not have yet. */
	onUnsent?: (unsent: boolean) => void;
	/** The database entry whose page this is. */
	belongsTo?: import("./editor/unsent").KeptFor;
	/** The text uses the whole width of the window. */
	fullWidth?: boolean;
	/** Tests hand in a fake socket factory. */
	createSocket?: (url: string) => import("./editor/collab").SocketLike;
};

export function LazyNoteEditor(props: LazyNoteEditorProps) {
	return (
		<Suspense fallback={<Skeleton lines={6} />}>
			<NoteEditor {...props} />
		</Suspense>
	);
}
