import { BlockSelectionPlugin } from "@platejs/selection/react";
import {
	ElementProvider,
	type PlateContentProps,
	PlateElement,
	type PlateElementProps,
	useEditorRef,
} from "platejs/react";

import { BlockDraggable } from "@/features/notes/editor/ui/block-draggable";
import { BlockSelection } from "@/features/notes/editor/ui/block-selection";

const NOTE = "Needs a newer neod";

/**
 * An element no plugin of this editor knows (see `plugins/later-kit.tsx`). Without editable text it is a quiet chip or
 * box; with text, the text is shown as it is and only marked.
 */
function LaterElement(props: PlateElementProps) {
	const editor = useEditorRef();
	const { attributes, children, element, path } = props;
	const inline = editor.api.isInline(element);
	const isVoid = editor.api.isVoid(element);
	const selectable =
		!inline &&
		!!editor
			.getApi(BlockSelectionPlugin)
			.blockSelection?.isSelectable(element, path);

	const note = isVoid ? (
		<span
			className={
				inline
					? "mx-0.5 inline-block rounded-md border border-border bg-muted px-1.5 text-muted-foreground text-sm"
					: "block select-none rounded-md border border-border border-dashed bg-muted/50 px-3 py-2 text-muted-foreground text-sm"
			}
			contentEditable={false}
			data-neo-later=""
		>
			{NOTE}
		</span>
	) : null;

	const body = (
		<PlateElement
			{...props}
			editor={editor}
			as={inline ? "span" : "div"}
			// the indent the editor gives its own blocks
			style={
				!inline && typeof element.indent === "number"
					? { marginLeft: element.indent * 24 }
					: undefined
			}
			attributes={{
				...attributes,
				...(isVoid ? {} : { title: NOTE }),
				...(selectable ? { "data-block-id": element.id as string } : {}),
			}}
			className={[
				selectable ? "slate-selectable" : "",
				isVoid
					? inline
						? ""
						: "relative py-1"
					: inline
						? "underline decoration-muted-foreground decoration-dotted underline-offset-4"
						: "relative border-border border-l-2 border-dashed pl-2",
			].join(" ")}
		>
			{note}
			{children}
			{selectable ? (
				<BlockSelection
					{...props}
					plugin={{ key: element.type } as PlateElementProps["plugin"]}
				/>
			) : null}
		</PlateElement>
	);
	// The drag handle, as around the blocks of the editor. Not for a chip: its path can look like a block's in a column.
	const drag = BlockDraggable({ ...props, editor } as never);
	return (
		// Plate gives its own elements this context; the handle needs it.
		<ElementProvider
			element={element}
			entry={[element, path]}
			path={path}
			scope={element.type}
		>
			{!inline && drag
				? drag({ ...props, editor, children: body } as never)
				: body}
		</ElementProvider>
	);
}

/** `renderElement` of the editable: Plate calls it for the elements no plugin draws. */
export const renderLater: NonNullable<PlateContentProps["renderElement"]> = (
	props,
) => <LaterElement {...(props as unknown as PlateElementProps)} />;
