// One version, or what changed since it, in the editor itself: read only, and with no connection to the page. Nothing done
// here can reach a note.
import { diffPages } from "@neo/shared";
import { TogglePlugin } from "@platejs/toggle/react";
import type { Value } from "platejs";
import { Plate, useEditorRef, usePlateEditor } from "platejs/react";
import {
	type RefObject,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { NotesViewKit } from "../editor/plugins";
import { Editor, EditorContainer } from "../editor/ui/editor";
import { TooltipProvider } from "../editor/ui/tooltip";
import { copyContent } from "./copy";
import { DiffKit } from "./diff-kit";
import { pageBlocks, withFreshIds } from "./model";
import { useVersionPictures } from "./use-version-pictures";
import "../editor/editor.css";

export type VersionPageProps = {
	content: unknown[];
	/** Show what changed since, instead of the page as it was. */
	changes: boolean;
	/** The page as it is now; only needed for the changes, null while it is not there. */
	pageNow: unknown[] | null;
};

/**
 * The content as one object for as long as it reads the same, and a number that goes up when it does not. Every new number
 * is a new editor: filling one a second time (`setValue`) takes minutes on a long page.
 */
function useSteady(content: unknown[]) {
	const last = useRef({ content, text: "", number: 0 });
	return useMemo(() => {
		const text = JSON.stringify(content);
		if (text !== last.current.text)
			last.current = { content, text, number: last.current.number + 1 };
		return last.current;
	}, [content]);
}

/** A page of more blocks takes seconds to compare: it is compared again only on request. */
const LONG_PAGE = 800;

/** The page the changes are worked out against: the page now, held still where that page is a long one. */
function useCompared(pageNow: unknown[] | null) {
	const [held, setHeld] = useState(pageNow);
	const long = pageNow !== null && pageNow.length > LONG_PAGE;
	if (held !== pageNow && (!long || held === null)) setHeld(pageNow);
	const changed = useMemo(
		() =>
			long &&
			held !== null &&
			held !== pageNow &&
			JSON.stringify(held) !== JSON.stringify(pageNow),
		[long, held, pageNow],
	);
	return {
		compared: long ? held : pageNow,
		changed,
		again: () => setHeld(pageNow),
	};
}

export function VersionPage({ content, changes, pageNow }: VersionPageProps) {
	const blocks = useMemo(() => pageBlocks(content), [content]);
	const { compared, changed, again } = useCompared(pageNow);
	const diff = useMemo(
		() =>
			changes && compared ? diffPages(blocks, pageBlocks(compared)) : null,
		[changes, blocks, compared],
	);
	const shown = useSteady(diff ? diff.content : blocks);
	// Kept here, for the editor that takes over when the page changed: the reader stays where they were.
	const scroll = useRef(0);
	if (changes && !diff)
		return (
			<div className="nt-version-state">
				<Skeleton lines={6} />
			</div>
		);
	const same =
		diff &&
		diff.summary.added + diff.summary.removed + diff.summary.changed === 0;
	return (
		<div className="nt-version-page" data-changes={changes}>
			{diff && changed ? (
				<p className="nt-diff-legend" role="status">
					The page has changed.{" "}
					<Button icon="refresh" onClick={again} size="sm">
						Compare again
					</Button>
				</p>
			) : null}
			{diff ? (
				<p className="nt-diff-legend">
					{same ? (
						"Nothing has changed since then."
					) : (
						<>
							Compared with the page now.{" "}
							<ins className="nt-diff-text is-added">Green</ins> is new since
							then, <del className="nt-diff-text is-removed">red</del> is gone
							since then.
						</>
					)}
					{diff.coarse
						? " This page is large, so only whole blocks are compared."
						: null}
				</p>
			) : null}
			<Viewer
				content={shown.content}
				key={`${changes}-${shown.number}`}
				marked={diff !== null}
				scroll={scroll}
			/>
		</div>
	);
}

function Viewer({
	content,
	marked,
	scroll,
}: {
	content: readonly unknown[];
	marked: boolean;
	scroll: RefObject<number>;
}) {
	const [prepared] = useState(() => withFreshIds(content));
	const editor = usePlateEditor({
		plugins: marked ? [...NotesViewKit, ...DiffKit] : NotesViewKit,
		value: prepared.value as Value,
		// A comparison puts inline elements side by side: the editor adds the empty texts it needs, in this copy only.
		shouldNormalizeEditor: marked,
	});
	// A change inside a folded part has to be seen.
	useEffect(() => {
		if (marked)
			editor.setOption(TogglePlugin, "openIds", new Set(prepared.toggles));
	}, [editor, marked, prepared]);

	const box = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const scroller = box.current?.firstElementChild;
		if (scroller) scroller.scrollTop = scroll.current;
	}, [scroll]);

	return (
		<TooltipProvider delayDuration={300}>
			<div
				className="nt-version-scroll"
				onScrollCapture={(event) => {
					scroll.current = (event.target as HTMLElement).scrollTop;
				}}
				ref={box}
			>
				<Plate editor={editor} readOnly>
					<EditorContainer className="notes-editor">
						<Editor
							aria-label={marked ? "Changes" : "The page then"}
							// Read only, the editor has no role of its own, and a name needs one.
							role="region"
						/>
						{marked ? null : <CopyPart />}
					</EditorContainer>
				</Plate>
			</div>
		</TooltipProvider>
	);
}

/** "Copy this part", under whatever is selected in the version. */
function CopyPart() {
	const toast = useToast();
	const [part, setPart] = useState<{ top: number; left: number } | null>(null);
	const box = useRef<HTMLDivElement>(null);
	const editor = useEditorRef();
	const picture = useVersionPictures(editor.children);

	useEffect(() => {
		const look = () => {
			const host = box.current?.parentElement;
			const selection = window.getSelection();
			if (!host || !selection || selection.rangeCount === 0) return;
			const range = selection.getRangeAt(0);
			const editable = host.querySelector("[data-slate-editor]");
			if (
				selection.isCollapsed ||
				!editable?.contains(range.commonAncestorContainer)
			) {
				setPart(null);
				return;
			}
			const at = range.getBoundingClientRect();
			const outer = host.getBoundingClientRect();
			setPart({
				top: at.bottom - outer.top + host.scrollTop + 8,
				left: Math.max(
					8,
					Math.min(at.left + at.width / 2 - outer.left - 70, outer.width - 160),
				),
			});
		};
		document.addEventListener("selectionchange", look);
		return () => document.removeEventListener("selectionchange", look);
	}, []);

	const copy = async () => {
		const selection = window.getSelection();
		if (!selection || selection.rangeCount === 0) return;
		const range = editor.api.toSlateRange(selection, {
			exactMatch: false,
			suppressThrow: true,
		});
		if (!range) return;
		const html = document.createElement("div");
		html.append(selection.getRangeAt(0).cloneContents());
		let leftOut = "";
		const done = await copyContent(
			editor.api.fragment(range),
			html.innerHTML,
			selection.toString(),
			{
				of: picture,
				leftOut: (message) => {
					leftOut = message;
				},
			},
		);
		toast(done ? leftOut || "Copied" : "The browser did not allow copying", {
			kind: done ? (leftOut ? "info" : "success") : "error",
		});
	};

	return (
		<div contentEditable={false} ref={box}>
			{part ? (
				<div className="nt-copy-part" style={part}>
					<Button
						icon="copy"
						// Pressing it must not take the selection away.
						onMouseDown={(event) => event.preventDefault()}
						onClick={() => void copy()}
						size="sm"
					>
						Copy this part
					</Button>
				</div>
			) : null}
		</div>
	);
}
