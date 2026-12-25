import {
	BLOCK_CONTEXT_MENU_ID,
	BlockMenuPlugin,
	BlockSelectionPlugin,
} from "@platejs/selection/react";
import { KEYS, type TImageElement } from "platejs";
import {
	type PlateEditor,
	useEditorPlugin,
	useEditorReadOnly,
	usePluginOption,
} from "platejs/react";
import type * as React from "react";
import { useCallback } from "react";
import { selectBlockForMenu } from "@/features/notes/editor/block-menu-target";
import { isOwnFileUrl } from "@/features/notes/editor/embed";
import { useImageActions } from "@/features/notes/editor/image-actions";
import {
	ALIGNS,
	setAlign,
	setBlockColour,
} from "@/features/notes/editor/text-style";
import { setBlockType } from "@/features/notes/editor/transforms";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuGroup,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuSub,
	ContextMenuSubContent,
	ContextMenuSubTrigger,
	ContextMenuTrigger,
} from "@/features/notes/editor/ui/context-menu";
import {
	ALIGN_LOOKS,
	Swatches,
} from "@/features/notes/editor/ui/text-style-buttons";
import { useIsTouchDevice } from "@/features/notes/editor/use-is-touch-device";
import { useTurnIntoTodo } from "@/features/notes/editor/use-turn-into-todo";

/** The right-click menu of a block selection (delete, duplicate, turn into, indent, align). */
export function BlockContextMenu({ children }: { children: React.ReactNode }) {
	const { api, editor } = useEditorPlugin(BlockMenuPlugin);
	const isTouch = useIsTouchDevice();
	const readOnly = useEditorReadOnly();
	const openId = usePluginOption(BlockMenuPlugin, "openId");
	const isOpen = openId === BLOCK_CONTEXT_MENU_ID;
	const selectedIds = usePluginOption(BlockSelectionPlugin, "selectedIds");
	const imageActions = useImageActions();
	const turnIntoTodo = useTurnIntoTodo();
	const selectedPaths = () =>
		editor
			.getApi(BlockSelectionPlugin)
			.blockSelection.getNodes()
			.map(([, path]) => path);
	// how many entries the lines of the menu would make; null when they are no check list
	const entries = isOpen ? turnIntoTodo.count(selectedPaths()) : null;
	// The picture the menu is about: the only selected block, and one the page shows.
	const image = ((): TImageElement | undefined => {
		if (!isOpen || selectedIds?.size !== 1) return undefined;
		const node = editor
			.getApi(BlockSelectionPlugin)
			.blockSelection.getNodes()[0]?.[0] as TImageElement | undefined;
		return node?.type === editor.getType(KEYS.img) && isOwnFileUrl(node.url)
			? node
			: undefined;
	})();

	const handleTurnInto = useCallback(
		(type: string) => {
			for (const [, path] of editor
				.getApi(BlockSelectionPlugin)
				.blockSelection.getNodes()) {
				setBlockType(editor, type, { at: path });
			}
		},
		[editor],
	);

	// Around the page inside what opens the menu, so that it is asked first.
	const page = (
		<div
			className="contents"
			onContextMenu={(event) => {
				const target = event.target as HTMLElement;
				if (target.dataset.slateEditor !== "true")
					return selectBlockForMenu(editor, event);
				// The menu key in text: the browser's own menu, as for a right click in the line of the cursor. (A picture
				// has the block menu, below.)
				const keyboard = event.button !== 2 && !event.ctrlKey;
				if (keyboard && editor.api.isFocused() && !selectedImage(editor))
					event.stopPropagation();
			}}
		>
			{children}
		</div>
	);

	if (isTouch) return page;

	return (
		<ContextMenu
			modal={false}
			onOpenChange={(open) => {
				if (!open) api.blockMenu.hide();
			}}
		>
			<ContextMenuTrigger
				asChild
				// A read-only page has no block menu: a picture there keeps the browser's own.
				disabled={readOnly}
				onContextMenu={(event) => {
					const target = event.target as HTMLElement;
					const dataset = target.dataset;
					if (readOnly && target.tagName === "IMG") return;
					// The menu key (Shift+F10) asks the editor itself: with a picture selected, ask the picture.
					const keyboard = event.button !== 2 && !event.ctrlKey;
					if (dataset?.slateEditor === "true" && keyboard && !readOnly) {
						const img = selectedImage(editor);
						if (img) {
							event.preventDefault();
							const rect = img.getBoundingClientRect();
							setTimeout(() => {
								img.dispatchEvent(
									new MouseEvent("contextmenu", {
										bubbles: true,
										cancelable: true,
										button: 2,
										clientX: rect.left + 24,
										clientY: rect.top + 24,
									}),
								);
							}, 0);
							return;
						}
					}
					const disabled =
						dataset?.slateEditor === "true" ||
						readOnly ||
						dataset?.plateOpenContextMenu === "false";
					if (disabled) return event.preventDefault();
					setTimeout(() => {
						api.blockMenu.show(BLOCK_CONTEXT_MENU_ID, {
							x: event.clientX,
							y: event.clientY,
						});
					}, 0);
				}}
			>
				<div className="w-full">{page}</div>
			</ContextMenuTrigger>
			{isOpen && (
				<ContextMenuContent
					className="w-64"
					onCloseAutoFocus={(e) => {
						e.preventDefault();
						editor.getApi(BlockSelectionPlugin).blockSelection.focus();
					}}
				>
					{image ? (
						<>
							<ContextMenuGroup>
								{imageActions(image).map((action) => (
									<ContextMenuItem key={action.label} onSelect={action.run}>
										{action.label}
									</ContextMenuItem>
								))}
							</ContextMenuGroup>
							<ContextMenuSeparator />
						</>
					) : null}
					<ContextMenuGroup>
						<ContextMenuItem
							onClick={() => {
								editor
									.getTransforms(BlockSelectionPlugin)
									.blockSelection.removeNodes();
								editor.tf.focus();
							}}
						>
							Delete
						</ContextMenuItem>
						<ContextMenuItem
							onClick={() => {
								editor
									.getTransforms(BlockSelectionPlugin)
									.blockSelection.duplicate();
							}}
						>
							Duplicate
						</ContextMenuItem>
						<ContextMenuSub>
							<ContextMenuSubTrigger>Turn into</ContextMenuSubTrigger>
							<ContextMenuSubContent className="w-48">
								<ContextMenuItem onClick={() => handleTurnInto(KEYS.p)}>
									Paragraph
								</ContextMenuItem>
								<ContextMenuItem onClick={() => handleTurnInto(KEYS.h1)}>
									Heading 1
								</ContextMenuItem>
								<ContextMenuItem onClick={() => handleTurnInto(KEYS.h2)}>
									Heading 2
								</ContextMenuItem>
								<ContextMenuItem onClick={() => handleTurnInto(KEYS.h3)}>
									Heading 3
								</ContextMenuItem>
								<ContextMenuItem
									onClick={() => handleTurnInto(KEYS.blockquote)}
								>
									Blockquote
								</ContextMenuItem>
							</ContextMenuSubContent>
						</ContextMenuSub>
						<ContextMenuSub>
							<ContextMenuSubTrigger>Colour</ContextMenuSubTrigger>
							<ContextMenuSubContent className="w-auto p-2">
								<Swatches
									onPick={(kind, colour) => {
										setBlockColour(editor, kind, colour, selectedPaths());
										api.blockMenu.hide();
									}}
								/>
							</ContextMenuSubContent>
						</ContextMenuSub>
						<ContextMenuSub>
							<ContextMenuSubTrigger>Alignment</ContextMenuSubTrigger>
							<ContextMenuSubContent className="w-48">
								{ALIGNS.map((align) => (
									<ContextMenuItem
										key={align}
										onClick={() => setAlign(editor, align, selectedPaths())}
									>
										{ALIGN_LOOKS[align].name}
									</ContextMenuItem>
								))}
							</ContextMenuSubContent>
						</ContextMenuSub>
						{entries === null ? null : (
							<ContextMenuItem
								onClick={() => turnIntoTodo.run(selectedPaths())}
							>
								Turn into to-do list
							</ContextMenuItem>
						)}
					</ContextMenuGroup>

					<ContextMenuGroup>
						<ContextMenuItem
							onClick={() =>
								editor
									.getTransforms(BlockSelectionPlugin)
									.blockSelection.setIndent(1)
							}
						>
							Indent
						</ContextMenuItem>
						<ContextMenuItem
							onClick={() =>
								editor
									.getTransforms(BlockSelectionPlugin)
									.blockSelection.setIndent(-1)
							}
						>
							Outdent
						</ContextMenuItem>
					</ContextMenuGroup>
					{entries ? (
						<p className="max-w-60 px-2 pt-1 pb-1.5 text-muted-foreground text-xs">
							{entries === 1
								? "“Turn into to-do list” makes a database with this line."
								: `Makes a database with these ${entries} lines.`}{" "}
							Due dates can then be set.
						</p>
					) : null}
				</ContextMenuContent>
			)}
		</ContextMenu>
	);
}

/** The <img> of the picture the text cursor is on, if the cursor is on one. */
function selectedImage(editor: PlateEditor): HTMLImageElement | null {
	const entry = editor.api.above({ match: { type: editor.getType(KEYS.img) } });
	const found =
		entry ?? editor.api.node({ match: { type: editor.getType(KEYS.img) } });
	if (!found) return null;
	return editor.api.toDOMNode(found[0])?.querySelector("img") ?? null;
}
