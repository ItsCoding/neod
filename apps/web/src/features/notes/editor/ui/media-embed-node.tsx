// An embedded address. Based on the Plate playground template's media embed (MIT, see THIRD-PARTY-NOTICES.md); its YouTube
// and tweet players are gone (they load code and frames from other sites, which the panel's CSP refuses). The address is
// framed only when `embedSrc` allows it (https, one of neo's own apps); anything else is shown as a plain link.
import { MediaEmbedPlugin, useMediaState } from "@platejs/media/react";
import { ResizableProvider, useResizableValue } from "@platejs/resizable";
import { ExternalLinkIcon } from "lucide-react";
import { sanitizeUrl, type TMediaEmbedElement } from "platejs";
import type { PlateElementProps } from "platejs/react";
import { PlateElement, withHOC } from "platejs/react";

import { embedSrc } from "@/features/notes/editor/embed";
import { cn } from "@/lib/utils";

import { Caption, CaptionTextarea } from "./caption";
import { MediaToolbar } from "./media-toolbar";
import {
	mediaResizeHandleVariants,
	Resizable,
	ResizeHandle,
} from "./resize-handle";

export const MediaEmbedElement = withHOC(
	ResizableProvider,
	function MediaEmbedElement(props: PlateElementProps<TMediaEmbedElement>) {
		const { align = "center", focused, selected, unsafeUrl } = useMediaState();
		const width = useResizableValue("width");
		const src = embedSrc(unsafeUrl ?? "");
		const href = sanitizeUrl(unsafeUrl ?? "", {
			allowedSchemes: ["http", "https"],
		});

		return (
			<MediaToolbar plugin={MediaEmbedPlugin}>
				<PlateElement className="py-2.5" {...props}>
					<figure
						className="group relative m-0 w-full cursor-default"
						contentEditable={false}
					>
						<Resizable
							align={align}
							options={{ align, maxWidth: "100%", minWidth: 100 }}
						>
							<ResizeHandle
								className={mediaResizeHandleVariants({ direction: "left" })}
								options={{ direction: "left" }}
							/>

							{src ? (
								<div className="pb-[56.25%]">
									<iframe
										allowFullScreen
										className={cn(
											"absolute top-0 left-0 size-full rounded-sm border-0",
											focused && selected && "ring-2 ring-ring",
										)}
										referrerPolicy="no-referrer"
										sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
										src={src}
										title="Embedded page"
									/>
								</div>
							) : (
								<div className="flex items-center gap-2 rounded-sm bg-muted p-3 text-sm">
									<ExternalLinkIcon className="size-4 shrink-0 text-muted-foreground" />
									{href ? (
										<a
											className="truncate text-primary underline underline-offset-4"
											href={href}
											rel="noopener noreferrer"
											target="_blank"
										>
											{href}
										</a>
									) : (
										<span className="truncate text-muted-foreground">
											{unsafeUrl || "Empty embed"}
										</span>
									)}
								</div>
							)}

							<ResizeHandle
								className={mediaResizeHandleVariants({ direction: "right" })}
								options={{ direction: "right" }}
							/>
						</Resizable>

						<Caption align={align} style={{ width }}>
							<CaptionTextarea placeholder="Write a caption..." />
						</Caption>
					</figure>

					{props.children}
				</PlateElement>
			</MediaToolbar>
		);
	},
);
