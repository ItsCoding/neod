import {
	FloatingMedia as FloatingMediaPrimitive,
	FloatingMediaStore,
	useFloatingMediaValue,
	useImagePreviewValue,
} from "@platejs/media/react";
import { cva } from "class-variance-authority";
import { Link, Trash2Icon } from "lucide-react";
import { KEYS, type TImageElement, type WithRequiredKey } from "platejs";
import {
	useEditorRef,
	useEditorSelector,
	useElement,
	useFocusedLast,
	useReadOnly,
	useRemoveNodeButton,
	useSelected,
} from "platejs/react";
import * as React from "react";

import { isOwnFileUrl } from "@/features/notes/editor/embed";
import { useImageActions } from "@/features/notes/editor/image-actions";
import { Button, buttonVariants } from "@/features/notes/editor/ui/button";
import {
	Popover,
	PopoverAnchor,
	PopoverContent,
} from "@/features/notes/editor/ui/popover";
import { Separator } from "@/features/notes/editor/ui/separator";

import { CaptionButton } from "./caption";

const inputVariants = cva(
	"flex h-[28px] w-full rounded-md border-none bg-transparent px-1.5 py-1 text-base placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-transparent md:text-sm",
);

export function MediaToolbar({
	children,
	plugin,
}: {
	children: React.ReactNode;
	plugin: WithRequiredKey;
}) {
	const editor = useEditorRef();
	const readOnly = useReadOnly();
	const selected = useSelected();
	const isFocusedLast = useFocusedLast();
	const selectionCollapsed = useEditorSelector(
		(editor) => !editor.api.isExpanded(),
		[],
	);
	const isImagePreviewOpen = useImagePreviewValue("isOpen", editor.id);
	const open =
		isFocusedLast &&
		!readOnly &&
		selected &&
		selectionCollapsed &&
		!isImagePreviewOpen;
	const isEditing = useFloatingMediaValue("isEditing");

	React.useEffect(() => {
		if (!open && isEditing) {
			FloatingMediaStore.set("isEditing", false);
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [open]);

	const element = useElement();
	const bar = React.useRef<HTMLDivElement>(null);
	const imageActions = useImageActions();
	const image =
		plugin.key === KEYS.img && isOwnFileUrl((element as TImageElement).url)
			? (element as TImageElement)
			: null;

	// The editor keeps Tab for indenting, so the toolbar of a picture could not be reached without a pointer: with a
	// picture selected, Tab steps into it (Shift+Tab is still the editor's, and Tab is too on a list item).
	const steps = open && image !== null && !image.listStyleType;
	React.useEffect(() => {
		if (!steps) return;
		const editable = editor.api.toDOMNode(editor);
		if (!editable) return;
		const onKeyDown = (event: KeyboardEvent) => {
			const plain = !event.shiftKey && !event.ctrlKey && !event.metaKey;
			if (event.key !== "Tab" || !plain || event.target !== editable) return;
			const first = bar.current?.querySelector("button");
			if (!first) return;
			event.preventDefault();
			event.stopPropagation();
			first.focus();
		};
		editable.addEventListener("keydown", onKeyDown, true);
		return () => editable.removeEventListener("keydown", onKeyDown, true);
	}, [steps, editor]);
	const { props: buttonProps } = useRemoveNodeButton({ element });

	return (
		<Popover modal={false} open={open}>
			<PopoverAnchor>{children}</PopoverAnchor>

			<PopoverContent
				className="w-auto p-1"
				onOpenAutoFocus={(e) => e.preventDefault()}
			>
				{isEditing ? (
					<div className="flex w-[330px] flex-col">
						<div className="flex items-center">
							<div className="flex items-center pr-1 pl-2 text-muted-foreground">
								<Link className="size-4" />
							</div>

							<FloatingMediaPrimitive.UrlInput
								className={inputVariants()}
								options={{ plugin }}
								placeholder="Paste the embed link..."
							/>
						</div>
					</div>
				) : (
					<div
						aria-label={image ? "Picture" : "Media"}
						className="box-content flex items-center"
						onKeyDown={(event) => {
							if (event.key !== "Escape") return;
							event.preventDefault();
							editor.tf.focus();
						}}
						ref={bar}
						role="toolbar"
					>
						{plugin.key === KEYS.mediaEmbed ? (
							<FloatingMediaPrimitive.EditButton
								className={buttonVariants({ size: "sm", variant: "ghost" })}
							>
								Edit link
							</FloatingMediaPrimitive.EditButton>
						) : null}

						{image
							? imageActions(image).map(({ label, icon: Icon, run }) => (
									<Button
										aria-label={label}
										key={label}
										onClick={run}
										size="sm"
										title={label}
										variant="ghost"
									>
										<Icon />
									</Button>
								))
							: null}

						<CaptionButton size="sm" variant="ghost">
							Caption
						</CaptionButton>

						<Separator className="mx-1 h-6" orientation="vertical" />

						<Button
							aria-label="Delete"
							size="sm"
							variant="ghost"
							{...buttonProps}
						>
							<Trash2Icon />
						</Button>
					</div>
				)}
			</PopoverContent>
		</Popover>
	);
}
