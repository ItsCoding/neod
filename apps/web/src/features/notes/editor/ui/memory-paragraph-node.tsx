// One of neod's paragraphs on a Memory page. The document holds a reference and no words: the words are the server's and
// are drawn here, as text and nothing else. It cannot be typed into; "Edit" turns it into the owner's own paragraph.

import clsx from "clsx";
import { NodeApi, type Path } from "platejs";
import {
	PlateElement,
	type PlateElementProps,
	useEditorRef,
	useEditorSelector,
	useReadOnly,
	useSelected,
} from "platejs/react";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import {
	type MemoryPageNote,
	useMemoryNote,
} from "@/features/memory/pages/context";
import {
	refIds,
	shownParagraphs,
	sourceOrder,
} from "@/features/memory/pages/model";
import { visible } from "@/features/memory/safe-text";

/** Brings a source of the list under the page into sight and puts the keyboard on it. */
function showSource(from: Element, fact: string) {
	const rows = from
		.closest(".notes-editor")
		?.querySelectorAll<HTMLElement>("[data-source]");
	const row = [...(rows ?? [])].find((r) => r.dataset.source === fact);
	row?.scrollIntoView({ block: "nearest" });
	row?.focus();
}

function Words({
	page,
	id,
	path,
}: {
	page: MemoryPageNote;
	id: string;
	path: () => Path | undefined;
}) {
	const editor = useEditorRef();
	const readOnly = useReadOnly();
	const go = useGo();
	const refs = useEditorSelector((e) => refIds(e.children).join(" "), []);
	const view = page.view;
	const shown = view && shownParagraphs(view);
	const paragraph = shown?.get(id);
	if (!view || !shown || !paragraph) return null;
	const order = sourceOrder(refs.split(" "), shown);
	const links = paragraph.links.flatMap(
		(link) => view.linked.find((page) => page.id === link) ?? [],
	);

	// the reference becomes the owner's paragraph, which remembers what it came from
	const edit = () => {
		const at = path();
		if (!at) return;
		// one step of its own for undo, apart from what was typed just before
		(
			editor as { undoManager?: { stopCapturing(): void } }
		).undoManager?.stopCapturing();
		editor.tf.withNewBatch(() => {
			editor.tf.withoutNormalizing(() => {
				editor.tf.removeNodes({ at });
				editor.tf.insertNodes(
					{ type: "p", from: id, children: [{ text: paragraph.text }] },
					{ at },
				);
			});
		});
		const end = editor.api.end(at);
		if (end) editor.tf.select(end);
		editor.tf.focus();
	};

	return (
		<>
			<p dir="auto" className="mp-words">
				{visible(paragraph.text)}
				{paragraph.facts.map((fact) => {
					const n = order.indexOf(fact) + 1;
					const source = view.sources.find((s) => s.id === fact);
					if (!source || n === 0) return null;
					return (
						<button
							key={fact}
							type="button"
							className="mp-mark"
							// drawn by the style sheet: a copied paragraph has no numbers in it
							data-n={n}
							aria-label={`Source ${n}: ${visible(source.title ?? source.text)}`}
							onClick={(event) => showSource(event.currentTarget, fact)}
						/>
					);
				})}
			</p>
			<div className="mp-foot">
				{paragraph.level === "guess" ? (
					<span className="badge badge-warn">A guess</span>
				) : null}
				{paragraph.outdated ? (
					<span className="badge badge-warn">
						A fact behind this was replaced
					</span>
				) : null}
				{links.map((link) => (
					<button
						key={link.id}
						type="button"
						className="chip mp-link"
						onClick={() => go(`/notes/${link.noteId}`)}
					>
						{visible(link.title ?? "Untitled")}
					</button>
				))}
				{readOnly ? null : (
					<Button
						size="sm"
						variant="ghost"
						icon="edit"
						className="mp-edit"
						aria-label="Edit this paragraph"
						onClick={edit}
					>
						Edit
					</Button>
				)}
			</div>
		</>
	);
}

export function MemoryParagraphNode(props: PlateElementProps) {
	const note = useMemoryNote();
	const editor = useEditorRef();
	const selected = useSelected();
	const id = String(props.element.paragraph);
	const page = note?.kind === "page" ? note : null;
	const there = !!page?.view && shownParagraphs(page.view).has(id);

	return (
		<PlateElement
			{...props}
			className={clsx("mp-ref", !there && "is-gone", selected && "is-selected")}
		>
			{there && page ? (
				// biome-ignore lint/a11y/noStaticElementInteractions: only keeps keys on the buttons away from the editor
				<div
					className="mp-own-ref"
					contentEditable={false}
					// Enter and Tab on a button are the button's, not the editor's
					onKeyDown={(event) => event.stopPropagation()}
					onMouseDown={(event) => event.preventDefault()}
				>
					<Words
						page={page}
						id={id}
						path={() => editor.api.findPath(props.element)}
					/>
				</div>
			) : null}
			{props.children}
		</PlateElement>
	);
}

/** The words a document's block holds, as the server reads them. */
export const blockText = (node: unknown) => NodeApi.string(node as never);
