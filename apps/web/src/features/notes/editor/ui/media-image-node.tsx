// A picture. Vendored from the Plate playground template (MIT, see THIRD-PARTY-NOTICES.md). The panel loads pictures from
// its own origin only, so an address that is not one of this server's attachments is shown as a link, never as an <img>.

import { useDraggable } from "@platejs/dnd";
import { Image, ImagePlugin, useMediaState } from "@platejs/media/react";
import { ResizableProvider, useResizableValue } from "@platejs/resizable";
import { ImageOffIcon } from "lucide-react";
import { sanitizeUrl, type TImageElement } from "platejs";
import type { PlateElementProps } from "platejs/react";
import { PlateElement, withHOC } from "platejs/react";
import { useState } from "react";
import { Menu } from "@/components/ui/menu";
import { useLongPress } from "@/features/home/grid/useLongPress";
import { stillThere, takeUp } from "@/features/notes/editor/block-ids-drag";

import { isOwnFileUrl } from "@/features/notes/editor/embed";
import { useImageActions } from "@/features/notes/editor/image-actions";
import { TOUCH_QUERY, useMediaQuery } from "@/lib/hooks";
import { cn } from "@/lib/utils";

import { Caption, CaptionTextarea } from "./caption";
import { MediaToolbar } from "./media-toolbar";
import {
	mediaResizeHandleVariants,
	Resizable,
	ResizeHandle,
} from "./resize-handle";

export const ImageElement = withHOC(
	ResizableProvider,
	function ImageElement(props: PlateElementProps<TImageElement>) {
		const {
			align = "center",
			focused,
			readOnly,
			selected,
			unsafeUrl,
		} = useMediaState();
		const width = useResizableValue("width");

		const { isDragging, handleRef } = useDraggable({
			element: props.element,
			drag: takeUp(props.editor, props.element.id),
		});
		// A finger has no right click and the block menu is off there: holding the picture opens the same entries.
		const [sheet, setSheet] = useState(false);
		const longPress = useLongPress(() => setSheet(true));
		// Where a finger is the pointer, a draggable picture would take the long press for a drag of its own.
		const finger = useMediaQuery(TOUCH_QUERY, false);
		const imageActions = useImageActions();

		if (!isOwnFileUrl(unsafeUrl ?? "")) {
			const href = sanitizeUrl(unsafeUrl ?? "", {
				allowedSchemes: ["http", "https"],
			});
			return (
				<PlateElement {...props} className="py-2.5">
					<div
						className="flex items-center gap-2 rounded-sm bg-muted p-3 text-sm"
						contentEditable={false}
					>
						<ImageOffIcon className="size-4 shrink-0 text-muted-foreground" />
						<span className="text-muted-foreground">
							Picture from another site (not loaded):
						</span>
						{href ? (
							<a
								className="truncate text-primary underline underline-offset-4"
								href={href}
								rel="noopener noreferrer"
								target="_blank"
							>
								{href}
							</a>
						) : null}
					</div>
					{props.children}
				</PlateElement>
			);
		}

		return (
			<MediaToolbar plugin={ImagePlugin}>
				<PlateElement {...props} className="py-2.5">
					<figure className="group relative m-0" contentEditable={false}>
						<Resizable align={align} options={{ align, readOnly }}>
							<ResizeHandle
								className={mediaResizeHandleVariants({ direction: "left" })}
								options={{ direction: "left" }}
							/>
							<div
								{...longPress}
								className="select-none [-webkit-touch-callout:none]"
							>
								<Image
									alt={props.attributes.alt as string | undefined}
									className={cn(
										"block w-full max-w-full cursor-pointer object-cover px-0",
										"rounded-sm",
										focused && selected && "ring-2 ring-ring",
										isDragging && "opacity-50",
									)}
									// a finger scrolls or opens the menu here, it does not drag
									data-block-handle={finger ? undefined : true}
									draggable={finger ? false : undefined}
									ref={finger ? undefined : handleRef}
								/>
							</div>
							<ResizeHandle
								className={mediaResizeHandleVariants({ direction: "right" })}
								options={{ direction: "right" }}
							/>
						</Resizable>

						{sheet ? (
							<Menu
								items={imageActions(props.element).map((action) => ({
									label: action.label,
									onSelect: action.run,
								}))}
								label="Picture"
								onOpenChange={setSheet}
								open
								trigger={<span aria-hidden className="block h-0" />}
							/>
						) : null}

						<Caption align={align} style={{ width }}>
							<CaptionTextarea
								onFocus={(e) => {
									e.preventDefault();
								}}
								placeholder="Write a caption..."
								readOnly={readOnly}
							/>
						</Caption>
					</figure>

					{props.children}
				</PlateElement>
			</MediaToolbar>
		);
	},
);
