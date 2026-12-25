// The page of an entry, below its columns. There is none until something is typed: looking at an entry makes nothing.
// What is typed meanwhile stays in the box (and in this browser) until it is in the page.

import type { PlateEditor } from "platejs/react";
import {
	type KeyboardEvent,
	type ReactNode,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { copyText } from "@/lib/hooks";
import { useKeepMounted } from "@/lib/window";
import type { SocketLike } from "../editor/collab";
import type { NoteEditorEnv } from "../editor/context";
import { unsentRecords, watchUnsent } from "../editor/unsent";
import type { Kept } from "../editor/useNoteDoc";
import { LazyNoteEditor } from "../NoteEditorLazy";
import { History } from "../versions/History";
import type { PageNow } from "../versions/model";
import { typeInto } from "./draft-editor";
import {
	claimDraft,
	clearDraft,
	closeBox,
	draftsOf,
	givenDraft,
	holdBox,
	isComposing,
	openBox,
	readDraft,
	setComposing,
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
	title,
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
	notify: NoteEditorEnv["notify"];
	/** The entry's title, which is its page's. */
	title?: string;
	createSocket?: (url: string) => SocketLike;
	/** The version history of the page is shown in place of it. */
	history: boolean;
	onHistory(open: boolean): void;
	/** The tags of the page, as a page has them. */
	tags?(pageId: string, disabled: boolean): ReactNode;
	now(): number;
}) {
	/** Which draft this box writes: one of its own, or the one that was left. */
	const id = useId();
	const [box, setBox] = useState(() => openBox(entryId, id));
	useEffect(() => {
		holdBox(entryId, id, box);
		return () => {
			closeBox(id);
			setComposing(entryId, box, false);
		};
	}, [entryId, id, box]);
	const [draft, setDraft] = useState(() => readDraft(entryId, box));
	/** Text for this entry is kept that this box does not show. */
	const others = () => draftsOf(entryId).some((one) => one.box !== box);
	const [more, setMore] = useState(others);
	const [made, setMade] = useState<string | null>(null);
	const [failed, setFailed] = useState<string | null>(null);
	const pageId = saved ?? made;
	/** The editor has taken over from the box. */
	const [handed, setHanded] = useState(() => saved !== null && draft === "");
	const field = useRef<HTMLTextAreaElement>(null);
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
		if (draftsOf(entryId).length > 0 && saved === null && !deleted) make();
	}, []);

	// The connection is back: what could not be made is made now.
	const was = useRef(online);
	useEffect(() => {
		const back = online && !was.current;
		was.current = online;
		if (back && failed && draft !== "" && saved === null && !deleted) make();
	});

	// The draft can be taken into the page by another box, or be written by a second tab: the box shows what is stored.
	useEffect(
		() =>
			watchUnsent(() => {
				setMore(draftsOf(entryId).some((one) => one.box !== box));
				if (!composing.current) setDraft(readDraft(entryId, box));
			}),
		[entryId, box],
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
			const shownBox = field.current;
			// Focus first, then read: no key press can come between the two.
			if (shownBox && shown.current && document.activeElement === shownBox)
				editor.tf.focus({ edge: "endEditor" });
			// What is stored, not what the box shows: another block or tab may have taken it. Every box's, in one go.
			// (but one that is composing a character: its own editor takes it when it is done)
			const all = draftsOf(entryId).filter(
				(one) => !isComposing(entryId, one.box),
			);
			if (all.length > 0) {
				// What was typed into the page before a reload, and arrived, is not typed a second time.
				const lines = new Set(
					editor.children.map((_, i) => editor.api.string([i])),
				);
				const missing = all.filter(
					(one) =>
						!one.sent || !one.text.split("\n").every((line) => lines.has(line)),
				);
				if (missing.length > 0)
					typeInto(editor, missing.map((one) => one.text).join("\n"));
				// They go only when something else holds them: the page's kept copy, or the server.
				const kept = keep();
				// Each only if it is still what was read here: another tab may have written more into it.
				const clear = (read: (string | undefined)[]) => () => {
					for (const [i, one] of all.entries())
						clearDraft(entryId, one.box, read[i]);
				};
				const read = all.map((one) => one.raw);
				if (kept.stored || missing.length === 0) clear(read)();
				else kept.onHeld(clear(all.map((one) => givenDraft(entryId, one.box))));
				// A draft of its own from here on: the old one may still be stored until the server has it.
				setBox(Math.random().toString(36).slice(2, 8));
			}
			setDraft("");
			setHanded(true);
		});
	};

	// Where nothing can be changed, what every box kept is offered in one.
	const keptText = readOnly
		? draftsOf(entryId)
				.map((one) => one.text)
				.join("\n")
		: "";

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
			{readOnly && keptText !== "" ? (
				<Banner
					action={
						<Button onClick={() => void copyText(keptText)} size="sm">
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
						const written = writeDraft(entryId, text, databaseId, box);
						setOnlyHere(!written.kept);
						if (written.box !== box) setBox(written.box);
						// After the write: what watches the drafts has looked under the old name by now.
						setDraft(text);
						if (text && pageId === null && !failed && !deleted) make();
					}}
					onCompositionEnd={() => {
						setComposing(entryId, box, false);
						const waiting = composing.current;
						composing.current = false;
						// After the change event of the composed text.
						if (typeof waiting === "function") setTimeout(waiting, 0);
					}}
					onCompositionStart={() => {
						composing.current = true;
						setComposing(entryId, box, true);
					}}
					placeholder={PAGE_HINT}
					readOnly={readOnly}
					ref={field}
					rows={Math.max(3, draft.split("\n").length + 1)}
					value={draft}
				/>
			)}
			{more && !handed && !readOnly ? (
				<p className="dim">
					More text typed for this entry is kept here too; it goes into the page
					with this.
				</p>
			) : null}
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
						title={title}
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
