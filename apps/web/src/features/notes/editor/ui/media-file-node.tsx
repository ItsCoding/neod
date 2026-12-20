// A file attachment. Vendored from the Plate playground template (MIT, see THIRD-PARTY-NOTICES.md). The download address
// must be one of this server's attachments (or a plain http/https link someone pasted); `javascript:`, `data:` and
// `blob:` addresses get no link.
import { useMediaState } from "@platejs/media/react";
import { ResizableProvider } from "@platejs/resizable";
import { FileUp } from "lucide-react";
import { sanitizeUrl, type TFileElement } from "platejs";
import type { PlateElementProps } from "platejs/react";
import { PlateElement, useReadOnly, withHOC } from "platejs/react";

import { isOwnFileUrl } from "@/features/notes/editor/embed";
import { cn } from "@/lib/utils";
import { Caption, CaptionTextarea } from "./caption";

export const FileElement = withHOC(
	ResizableProvider,
	function FileElement(props: PlateElementProps<TFileElement>) {
		const readOnly = useReadOnly();
		const { name, unsafeUrl } = useMediaState();
		const own = isOwnFileUrl(unsafeUrl ?? "");
		const url = own
			? unsafeUrl
			: (sanitizeUrl(unsafeUrl ?? "", { allowedSchemes: ["http", "https"] }) ??
				undefined);

		return (
			<PlateElement className="my-px rounded-sm" {...props}>
				<a
					className={cn(
						"group relative m-0 flex cursor-pointer items-center rounded px-0.5 py-[3px] hover:bg-muted",
					)}
					contentEditable={false}
					download={own ? name : undefined}
					href={url}
					rel="noopener noreferrer"
					target="_blank"
				>
					<div className={cn("flex items-center gap-1 p-1")}>
						<FileUp className="size-5" />
						<div>{name}</div>
					</div>

					<Caption align="left">
						<CaptionTextarea
							className="text-left"
							placeholder="Write a caption..."
							readOnly={readOnly}
						/>
					</Caption>
				</a>
				{props.children}
			</PlateElement>
		);
	},
);
