// The page of an entry, below its columns. There is none until something is typed: looking at an entry makes nothing.
// What is typed meanwhile stays in the box (and in this browser) until it is in the page.
import type { PlateEditor } from "platejs/react";
import {
	type KeyboardEvent,
	type ReactNode,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { copyText } from "@/lib/hooks";
import { useKeepMounted } from "@/lib/window";
import type { SocketLike } from "../editor/collab";
import { unsentRecords, watchUnsent } from "../editor/unsent";
import type { Kept } from "../editor/useNoteDoc";
import { LazyNoteEditor } from "../NoteEditorLazy";
import { History } from "../versions/History";
import type { PageNow } from "../versions/model";
import { typeInto } from "./draft-editor";
import {
	claimDraft,
	clearDraft,
	givenDraft,
	readDraft,
	writeDraft,
} from "./drafts";
import { plainError } from "./plain-error";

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
	history,
	onHistory,
	tags,
	now,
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
	/** The version history of the page is shown in place of it. */
	history: boolean;
	onHistory(open: boolean): void;
	/** The tags of the page, as a page has them. */
	tags?(pageId: string, disabled: boolean): ReactNode;
	now(): number;
}) {
	const [draft, setDraft] = useState(() => readDraft(entryId));
	const [made, setMade] = useState<string | null>(null);
	const [failed, setFailed] = useState<string | null>(null);
	const pageId = saved ?? made;
	/** The editor has taken over from the box. */
	const [handed, setHanded] = useState(() => saved !== null && draft === "");
	const box = useRef<HTMLTextAreaElement>(null);
	const making = useRef(false);
	/** True while a character is composed; a function once the editor waits for it. */
	const composing = useRef<boolean | (() => void)>(false);
	const shown = useRef(visible);
	shown.current = visible;
	const trashed = pageId !== null && !deleted && pageTrashed(pageId);
	const drafting = !handed && draft !== "";
	/** This browser would not store the draft. */
	const [onlyHere, setOnlyHere] = useState(false);
	useKeepMounted(drafting && onlyHere);
	const [unsent, setUnsent] = useState(
		() =>
			saved !== null &&
			unsentRecords(saved).some((r) => !r.refused && !r.stale),
	);
	const pending = drafting || unsent;
	const belongsTo = useMemo(
		() => ({ databaseId, entryId }),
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
				setFailed(plainError(error));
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

	// The draft can be taken into the page by another block or tab: the box does not hold on to it then.
	useEffect(
		() =>
			watchUnsent(() => {
				if (!composing.current && !readDraft(entryId)) setDraft("");
			}),
		[entryId],
	);

	const gone = useRef(false);
	useEffect(() => {
		gone.current = false;
		return () => {
			gone.current = true;
		};
	}, []);

	const takeOver = (editor: PlateEditor, keep: () => Kept) => {
		// Where nothing can be changed, the draft stays as it is.
		if (readOnly) return;
		// A character that is being composed is not there yet.
		if (composing.current) {
			composing.current = () => takeOver(editor, keep);
			return;
		}
		void claimDraft(entryId, () => {
			// The panel was closed while the claim was waited for: the draft stays for the next time.
			if (gone.current) return;
			const field = box.current;
			// Focus first, then read: no key press can come between the two.
			if (field && shown.current && document.activeElement === field)
				editor.tf.focus({ edge: "endEditor" });
			// What is stored, not what the box shows: another block or tab may have taken it.
			const text = readDraft(entryId);
			if (text) {
				typeInto(editor, text);
				// It goes only when something else holds it: the page's kept copy, or the server.
				const kept = keep();
				if (kept.stored) clearDraft(entryId);
				else {
					givenDraft(entryId);
					kept.onHeld(() => clearDraft(entryId));
				}
			}
			setDraft("");
			setHanded(true);
		});
	};

	const editor = pageId !== null && !deleted && !trashed;
	const past = history && editor;
	const [versionId, setVersionId] = useState<string | null>(null);
	const [pageNow, setPageNow] = useState<PageNow | null>(null);
	const historyButton = useRef<HTMLButtonElement>(null);
	const wasPast = useRef(past);
	useEffect(() => {
		if (wasPast.current === past) return;
		wasPast.current = past;
		if (past) return;
		setVersionId(null);
		// After the history has gone.
		if (shown.current) setTimeout(() => historyButton.current?.focus(), 0);
	}, [past]);

	// One step back, before the panel takes the key: from a version to the list, else out of the history.
	const onHistoryKey = (event: KeyboardEvent) => {
		if (event.key !== "Escape" || event.defaultPrevented) return;
		if (!event.currentTarget.contains(event.target as Node)) return;
		event.preventDefault();
		if (versionId) setVersionId(null);
		else onHistory(false);
	};

	return (
		<div className="db-entry-page">
			{editor && !past ? (
				<div className="db-page-head">
					{tags?.(pageId, readOnly || !online)}
					<Button
						className="db-page-history"
						icon="history"
						onClick={() => onHistory(true)}
						ref={historyButton}
						size="sm"
						variant="ghost"
					>
						Version history
					</Button>
				</div>
			) : null}
			{past ? (
				// biome-ignore lint/a11y/noStaticElementInteractions: Escape steps out of the history, from anywhere in it
				<div className="db-page-past" onKeyDown={onHistoryKey}>
					<History
						narrow
						noteId={pageId}
						now={now()}
						onClose={() => onHistory(false)}
						onSelect={setVersionId}
						page={pageNow}
						readOnly={readOnly || !online}
						trashed={false}
						versionId={versionId}
					/>
				</div>
			) : null}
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
			{readOnly && draft !== "" ? (
				<Banner
					action={
						<Button onClick={() => void copyText(draft)} size="sm">
							Copy text
						</Button>
					}
					kind="warn"
					title="Text on this device was not sent"
				>
					You may only view this page now. The text below stays in this browser.
				</Banner>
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
						setOnlyHere(!writeDraft(entryId, text, databaseId));
						if (text && pageId === null && !failed && !deleted) make();
					}}
					onCompositionEnd={() => {
						const waiting = composing.current;
						composing.current = false;
						// After the change event of the composed text.
						if (typeof waiting === "function") setTimeout(waiting, 0);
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
				// Stays behind the history: it goes on syncing, and it is what a version is compared with.
				<div
					className="db-entry-editor"
					data-waiting={(!handed && !readOnly) || undefined}
					hidden={past}
				>
					<LazyNoteEditor
						belongsTo={belongsTo}
						createSocket={createSocket}
						key={pageId}
						noteId={pageId}
						notify={notify}
						onEditorReady={takeOver}
						onPage={setPageNow}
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
