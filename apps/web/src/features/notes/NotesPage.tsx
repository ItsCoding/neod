import { useCallback } from "react";
import { type GoState, useGo } from "@/components/shell/nav";
import { Empty } from "@/components/ui/empty";
import { useFeatures } from "@/lib/features";
import { NotesApp } from "./NotesApp";

/** The address of a page of the Notes app: `/notes/<id>`, or `/notes` for none. */
export const noteHref = (id: string | null) => (id ? `/notes/${id}` : "/notes");

/**
 * The page of the Notes app, for the classic view and for a Notes window alike: the open page is the one in the address
 * (`/notes/<id>`, so a deep link, a reload and a saved layout all return to it), and opening another page moves the address.
 * At plain `/notes` the app opens the page this browser had open last.
 */
export function NotesPage({ id, entry }: { id?: string; entry?: string }) {
	const go = useGo();
	const features = useFeatures();
	const open = useCallback(
		(next: string | null, state?: GoState) => go(noteHref(next), state),
		[go],
	);

	// The server refuses the whole router with the feature off; say so instead of showing an app that cannot load.
	if (features && !features.includes("notes")) {
		return (
			<Empty
				icon="notebook"
				title="Notes is switched off"
				text="This host does not have the notes feature. Add `notes` to NEO_FEATURES and restart neod to switch it on."
			/>
		);
	}
	return <NotesApp entry={entry} noteId={id} onOpenNote={open} />;
}
