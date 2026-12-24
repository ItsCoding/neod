// Text in a database's own page (typed there with an older neod, or written by the Assistant): below the table, folded away.
// The editor is that of any page, and is made only when asked for.
import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { SocketLike } from "../editor/collab";
import { unsentRecords } from "../editor/unsent";
import { LazyNoteEditor } from "../NoteEditorLazy";
import "./own-text.css";

const ignore = () => {};

export function OwnText({
	id,
	hasText,
	readOnly,
	notify,
	createSocket,
}: {
	/** The note id of the database. */
	id: string;
	/** Whether neod has text there. */
	hasText: boolean;
	readOnly: boolean;
	notify(message: string, kind: "error" | "info" | "success"): void;
	createSocket?: (url: string) => SocketLike;
}) {
	// Changes of that text made here and not sent yet: opened, so that they are sent.
	const waiting = unsentRecords(id).some(
		(record) => !record.refused && !record.stale,
	);
	const [open, setOpen] = useState(waiting);
	// Open, it stays when the last letter is deleted, until it is closed.
	if (!hasText && !open && !waiting) return null;
	return (
		<section aria-label="Text of this database" className="db-own">
			<div className="db-own-head">
				<span>This database also has text of its own</span>
				<Button
					aria-expanded={open}
					onClick={() => setOpen(!open)}
					size="sm"
					variant="ghost"
				>
					{open ? "Hide" : "Show"}
				</Button>
			</div>
			{open ? (
				<div className="db-own-text">
					<LazyNoteEditor
						createSocket={createSocket}
						noteId={id}
						notify={notify}
						onState={ignore}
						readOnly={readOnly}
					/>
				</div>
			) : null}
		</section>
	);
}
