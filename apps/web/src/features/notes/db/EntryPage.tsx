// The page of an entry, below its columns. There is none until something is typed: looking at an entry makes nothing.
// What is typed meanwhile stays in the box (and in this browser) until it is in the page.
import type { PlateEditor } from "platejs/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { errorText } from "@/lib/errors";
import { useKeepMounted } from "@/lib/window";
import type { SocketLike } from "../editor/collab";
import { LazyNoteEditor } from "../NoteEditorLazy";
import { typeInto } from "./draft-editor";
import {
	clearDraft,
	hasUnsent,
	readDraft,
	unsentPage,
	writeDraft,
} from "./drafts";

export const PAGE_HINT =
	"Write something, or press / for blocks. The page is made with your first letter.";

export function EntryPage({
	databaseId,
	online,
	entryId,
	pageId: saved,
	deleted,
	visible,
	readOnly,
	pageTrashed,
	openPage,
	onPagesChanged,
	onPending,
	notify,
	createSocket,
}: {
	databaseId: string;
	/** Whether the database's connection is there: a page that could not be made is tried again with it. */
	online: boolean;
	entryId: string;
	/** As the entry has it; null without a page. */
	pageId: string | null;
	deleted: boolean;
	/** False when the panel is closed or shows another entry, while this one still has text on its way. */
	visible: boolean;
	readOnly: boolean;
	pageTrashed(pageId: string): boolean;
	/** The entry's page, made (or brought back from the trash) if need be. */
	openPage(): Promise<string>;
	onPagesChanged(): void;
	/** Whether typed text is not in the page yet. */
	onPending(pending: boolean): void;
	notify(message: string, kind: "error" | "info" | "success"): void;
	createSocket?: (url: string) => SocketLike;
}) {
	const [draft, setDraft] = useState(() => readDraft(entryId));
	const [made, setMade] = useState<string | null>(null);
	const [failed, setFailed] = useState<string | null>(null);
	const pageId = saved ?? made;
	/** The editor has taken over from the box. */
	const [handed, setHanded] = useState(() => saved !== null && draft === "");
	const box = useRef<HTMLTextAreaElement>(null);
	const making = useRef(false);
	const composing = useRef<PlateEditor | boolean>(false);
	const shown = useRef(visible);
	shown.current = visible;
	const trashed = pageId !== null && !deleted && pageTrashed(pageId);
	const drafting = !handed && draft !== "";
	useKeepMounted(drafting);
	const [unsent, setUnsent] = useState(() => hasUnsent(entryId));
	const pending = drafting || unsent;
	const keep = useMemo(
		() => unsentPage(databaseId, entryId),
		[databaseId, entryId],
	);

	const tell = useRef(onPending);
	tell.current = onPending;
	useEffect(() => {
		if (pending) {
			tell.current(true);
			return;
		}
		// The editor hands its change to the connection in a later task: it stays until then.
		const timer = setTimeout(() => tell.current(false), 50);
		return () => clearTimeout(timer);
	}, [pending]);

	const make = () => {
		if (making.current || readOnly) return;
		making.current = true;
		setFailed(null);
		openPage().then(
			(id) => {
				making.current = false;
				setMade(id);
				onPagesChanged();
			},
			(error) => {
				making.current = false;
				setFailed(errorText(error));
			},
		);
	};

	// Text left from before (the page could not be made then, or the window was closed).
	// biome-ignore lint/correctness/useExhaustiveDependencies: once, when the entry is opened
	useEffect(() => {
		if (draft !== "" && saved === null && !deleted) make();
	}, []);

	// The connection is back: what could not be made is made now.
	const was = useRef(online);
	useEffect(() => {
		const back = online && !was.current;
		was.current = online;
		if (back && failed && draft !== "" && saved === null && !deleted) make();
	});

	const takeOver = (editor: PlateEditor) => {
		// A character that is being composed is not there yet.
		if (composing.current) {
			composing.current = editor;
			return;
		}
		const field = box.current;
		// Focus first, then read: no key press can come between the two.
		if (field && shown.current && document.activeElement === field)
			editor.tf.focus({ edge: "endEditor" });
		const text = field?.value ?? readDraft(entryId);
		if (text) typeInto(editor, text);
		clearDraft(entryId);
		setDraft("");
		setHanded(true);
	};

	const editor = pageId !== null && !deleted && !trashed;

	return (
		<div className="db-entry-page">
			{trashed ? (
				<Banner
					action={
						readOnly ? undefined : (
							<Button onClick={make} size="sm">
								Bring it back
							</Button>
						)
					}
					kind="info"
				>
					The page of this entry is in the trash.
				</Banner>
			) : null}
			{failed && !handed ? (
				<Banner
					action={
						<Button onClick={make} size="sm">
							Try again
						</Button>
					}
					kind="error"
					title="The page could not be made"
				>
					{failed} What you typed is kept here.
				</Banner>
			) : failed && trashed ? (
				<p className="err" role="alert">
					{failed}
				</p>
			) : null}
			{handed && pageId !== null ? null : readOnly &&
				pageId === null &&
				draft === "" ? (
				<p className="dim">No page yet.</p>
			) : deleted && draft === "" ? null : trashed && draft === "" ? null : (
				<textarea
					aria-label="Page text"
					className="control db-draft"
					onChange={(event) => {
						const text = event.target.value;
						setDraft(text);
						writeDraft(entryId, text);
						if (text && pageId === null && !failed && !deleted) make();
					}}
					onCompositionEnd={() => {
						const waiting = composing.current;
						composing.current = false;
						// After the change event of the composed text.
						if (typeof waiting === "object")
							setTimeout(() => takeOver(waiting), 0);
					}}
					onCompositionStart={() => {
						composing.current = true;
					}}
					placeholder={PAGE_HINT}
					readOnly={readOnly}
					ref={box}
					rows={Math.max(3, draft.split("\n").length + 1)}
					value={draft}
				/>
			)}
			{editor ? (
				<div className="db-entry-editor" data-waiting={!handed || undefined}>
					<LazyNoteEditor
						createSocket={createSocket}
						keep={keep}
						key={pageId}
						noteId={pageId}
						notify={notify}
						onEditorReady={takeOver}
						onState={ignore}
						onUnsent={setUnsent}
						readOnly={readOnly}
					/>
				</div>
			) : null}
		</div>
	);
}

const ignore = () => {};
