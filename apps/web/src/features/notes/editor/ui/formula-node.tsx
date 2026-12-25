// A formula, on its own line or inside one. Its source is edited in a small field below it, live, as text is.

import { PathApi, type TElement } from "platejs";
import {
	PlateElement,
	type PlateElementProps,
	useEditorRef,
	useReadOnly,
	useSelected,
} from "platejs/react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/features/notes/editor/ui/button";
import {
	Popover,
	PopoverAnchor,
	PopoverContent,
} from "@/features/notes/editor/ui/popover";
import { sideOf, sourceOf, writeSource } from "../drawn-transforms";
import { focusText } from "../focus-text";
import { MAX_FORMULA, renderFormula } from "../formula";
import { useReconnects, useSeen } from "../use-drawn";
import "./drawn.css";

/** Draws `tex` into the returned element; the second value says why it could not. */
function useDrawnFormula(tex: string, display: boolean) {
	const target = useRef<HTMLSpanElement>(null);
	const seen = useSeen(target);
	const [fault, setFault] = useState("");
	const again = useReconnects();
	// biome-ignore lint/correctness/useExhaustiveDependencies: `again` asks once more
	useEffect(() => {
		if (!seen || !target.current) return;
		let current = true;
		const made = document.createElement("span");
		void renderFormula(made, tex, display).then(
			(result) => {
				if (!current) return;
				setFault(result.ok ? "" : result.reason);
				target.current?.replaceChildren(...(result.ok ? made.childNodes : []));
			},
			() => current && setFault("The formula could not be drawn."),
		);
		return () => {
			current = false;
		};
	}, [tex, display, seen, again]);
	return [target, fault] as const;
}

function SourceField({
	element,
	onDone,
}: {
	element: TElement;
	onDone: () => void;
}) {
	const editor = useEditorRef();
	const stored = sourceOf(element);
	const [draft, setDraft] = useState(stored);
	const written = useRef(stored);
	// What another device wrote.
	useEffect(() => {
		if (stored === written.current) return;
		written.current = stored;
		setDraft(stored);
	}, [stored]);
	return (
		<>
			<label className="mb-1 block font-medium text-muted-foreground text-xs">
				Formula (KaTeX)
				<textarea
					// biome-ignore lint/a11y/noAutofocus: the field was asked for
					autoFocus
					className="mt-1 block h-20 w-full resize-y rounded-md border border-input bg-background p-2 font-mono text-foreground text-xs"
					maxLength={MAX_FORMULA}
					onChange={(event) => {
						const next = event.target.value.replace(/\n/g, " ");
						setDraft(next);
						written.current = next;
						writeSource(editor, element, next);
					}}
					onKeyDown={(event) => {
						event.stopPropagation();
						if (
							event.key === "Escape" ||
							(event.key === "Enter" && !event.shiftKey)
						) {
							event.preventDefault();
							onDone();
						}
					}}
					spellCheck={false}
					value={draft}
				/>
			</label>
			<Button className="h-7 px-2" onClick={onDone} variant="ghost">
				Done
			</Button>
		</>
	);
}

/** A formula that a comparison shows in both its forms. */
function Side({ tex, display }: { tex: string; display: boolean }) {
	const [target, fault] = useDrawnFormula(tex, display);
	return (
		<>
			<span aria-hidden={fault ? true : undefined} ref={target} />
			{fault ? (
				<span className="nt-math-fault">
					<code>{tex}</code> <span>{fault}</span>
				</span>
			) : null}
			{!tex && !fault ? (
				<span className="text-muted-foreground">Empty formula</span>
			) : null}
		</>
	);
}

function Formula(props: PlateElementProps & { display: boolean }) {
	const { display, ...rest } = props;
	const element = rest.element as TElement;
	const editor = useEditorRef();
	const readOnly = useReadOnly();
	const selected = useSelected();
	const tex = sourceOf(element);
	// Only a comparison of versions has two of them.
	const before = sideOf(element, "added");
	const after = sideOf(element, "removed");
	const [open, setOpen] = useState(false);
	// A formula that was just made has no text and gets the cursor: its field opens by itself.
	const fresh = useRef(!tex);
	useEffect(() => {
		if (!selected || !fresh.current) return;
		fresh.current = false;
		setOpen(true);
	}, [selected]);
	// While the field is open the editor has no selection: it would otherwise put it back into the page after a write,
	// which takes the focus out of the field.
	const writing = open && !readOnly;
	useEffect(() => {
		if (writing) editor.tf.deselect();
	}, [writing, editor]);
	// Closed with a key or "Done": the cursor goes on after the formula. On it, typing would do nothing.
	const done = () => {
		setOpen(false);
		const path = editor.api.findPath(element);
		if (path) {
			const next = PathApi.next(path);
			const [after] = editor.api.node<TElement>(next) ?? [];
			// a block of its own needs a line under it that can be written into
			if (display && (!after || editor.api.isVoid(after)))
				editor.tf.insertNodes(editor.api.create.block(), { at: next });
			const to = editor.api.start(next);
			if (to) editor.tf.select(to);
		}
		focusText(editor);
	};

	const Tag = display ? "div" : "span";
	const shown =
		before && after && before !== after ? (
			<>
				<del>
					<Side display={display} tex={before} />
				</del>
				<ins>
					<Side display={display} tex={after} />
				</ins>
			</>
		) : (
			<Side display={display} tex={after || before} />
		);

	return (
		<PlateElement
			{...rest}
			as={Tag}
			attributes={{
				...rest.attributes,
				"data-plate-open-context-menu": true,
			}}
		>
			<Popover onOpenChange={setOpen} open={writing}>
				<PopoverAnchor asChild>
					{readOnly ? (
						<Tag
							className={display ? "nt-math is-block" : "nt-math is-inline"}
							contentEditable={false}
						>
							{shown}
						</Tag>
					) : (
						<button
							aria-label={`Edit the formula ${tex}`}
							className={[
								"nt-math",
								display ? "is-block" : "is-inline",
								selected ? "is-selected" : "",
							].join(" ")}
							contentEditable={false}
							onClick={() => setOpen(true)}
							type="button"
						>
							{shown}
						</button>
					)}
				</PopoverAnchor>
				<PopoverContent
					align="start"
					className="w-80 max-w-[92vw] p-2"
					onEscapeKeyDown={(event) => {
						event.preventDefault();
						done();
					}}
					onOpenAutoFocus={(event) => event.preventDefault()}
				>
					<SourceField element={element} onDone={done} />
				</PopoverContent>
			</Popover>
			{rest.children}
		</PlateElement>
	);
}

export const FormulaElement = (props: PlateElementProps) => (
	<Formula {...props} display />
);
export const InlineFormulaElement = (props: PlateElementProps) => (
	<Formula {...props} display={false} />
);
