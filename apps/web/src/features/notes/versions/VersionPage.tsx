// One version, or what changed since it, in the editor itself: read only, and with no connection to the page. Nothing done
// here can reach a note.
import { diffPages } from "@neo/shared";
import { TogglePlugin } from "@platejs/toggle/react";
import type { Value } from "platejs";
import { Plate, useEditorRef, usePlateEditor } from "platejs/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { NotesViewKit } from "../editor/plugins";
import { Editor, EditorContainer } from "../editor/ui/editor";
import { TooltipProvider } from "../editor/ui/tooltip";
import { copyContent } from "./copy";
import { DiffKit } from "./diff-kit";
import { pageBlocks, withFreshIds } from "./model";
import "../editor/editor.css";

export type VersionPageProps = {
	content: unknown[];
	/** Show what changed since, instead of the page as it was. */
	changes: boolean;
	/** The page as it is now; only needed for the changes, null while it is not there. */
	pageNow: unknown[] | null;
};

export function VersionPage({ content, changes, pageNow }: VersionPageProps) {
	const diff = useMemo(
		() =>
			changes && pageNow
				? diffPages(pageBlocks(content), pageBlocks(pageNow))
				: null,
		[changes, content, pageNow],
	);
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
				content={diff ? diff.content : pageBlocks(content)}
				key={changes ? "changes" : "then"}
				marked={diff !== null}
			/>
		</div>
	);
}

function Viewer({
	content,
	marked,
}: {
	content: readonly unknown[];
	marked: boolean;
}) {
	const prepared = useMemo(() => withFreshIds(content), [content]);
	const editor = usePlateEditor({
		plugins: marked ? [...NotesViewKit, ...DiffKit] : NotesViewKit,
		value: prepared.value as Value,
		// A comparison puts inline elements side by side: the editor adds the empty texts it needs, in this copy only.
		shouldNormalizeEditor: marked,
	});

	const shown = useRef(prepared);
	useEffect(() => {
		if (shown.current === prepared) return;
		shown.current = prepared;
		editor.tf.setValue(prepared.value as Value);
	}, [editor, prepared]);
	// A change inside a folded part has to be seen.
	useEffect(() => {
		if (marked)
			editor.setOption(TogglePlugin, "openIds", new Set(prepared.toggles));
	}, [editor, marked, prepared]);

	return (
		<TooltipProvider delayDuration={300}>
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
		</TooltipProvider>
	);
}

/** "Copy this part", under whatever is selected in the version. */
function CopyPart() {
	const toast = useToast();
	const [part, setPart] = useState<{ top: number; left: number } | null>(null);
	const box = useRef<HTMLDivElement>(null);
	const editor = useEditorRef();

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
		const done = await copyContent(
			editor.api.fragment(range),
			html.innerHTML,
			selection.toString(),
		);
		toast(done ? "Copied" : "The browser did not allow copying", {
			kind: done ? "success" : "error",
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
