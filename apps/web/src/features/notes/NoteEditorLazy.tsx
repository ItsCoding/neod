import { lazy, Suspense } from "react";
import { Skeleton } from "@/components/ui/empty";
import type { CollabState } from "./editor/collab";
import type { NoteEditorEnv } from "./editor/context";
import type { Peer } from "./editor/peers";

// The editor (Plate, Yjs and the vendored components) is its own chunk: it is fetched when a page is opened, not with the app.
const NoteEditor = lazy(() =>
	import("./editor/Editor").then((module) => ({ default: module.NoteEditor })),
);

export type LazyNoteEditorProps = {
	noteId: string;
	notify: NoteEditorEnv["notify"];
	onState: (state: CollabState) => void;
	onPeers?: (peers: Peer[]) => void;
	/** The name this device shows to the others (default: the one remembered in this browser). */
	label?: string;
	/** Put the cursor in the page once it is ready (a page that was just made). */
	autoFocus?: boolean;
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
