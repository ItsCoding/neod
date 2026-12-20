// The upload placeholder: shows the progress of a pasted, dropped or chosen file and turns into the image or file node
// once the server has stored it. Based on the Plate playground template (MIT, see THIRD-PARTY-NOTICES.md), with its
// uploadthing hook and its "mock upload" fallback replaced by `useUploadFile` (this server's `POST /api/notes/:id/files`).
// A refused upload removes the placeholder and tells the person why; the rest of the document is not touched.
import {
	PlaceholderPlugin,
	PlaceholderProvider,
	updateUploadHistory,
} from "@platejs/media/react";
import { FileUp, ImageIcon, Loader2Icon } from "lucide-react";
import type { TPlaceholderElement } from "platejs";
import { KEYS } from "platejs";
import type { PlateElementProps } from "platejs/react";
import { PlateElement, useEditorPlugin, withHOC } from "platejs/react";
import * as React from "react";
import { useUploadFile } from "@/features/notes/editor/use-upload-file";
import { formatBytes } from "@/lib/format";
import { cn } from "@/lib/utils";

const CONTENT: Record<
	string,
	{ accept: string | undefined; content: string; icon: React.ReactNode }
> = {
	[KEYS.file]: { accept: undefined, content: "Add a file", icon: <FileUp /> },
	[KEYS.img]: {
		accept: "image/*",
		content: "Add an image",
		icon: <ImageIcon />,
	},
};

export const PlaceholderElement = withHOC(
	PlaceholderProvider,
	function PlaceholderElement(props: PlateElementProps<TPlaceholderElement>) {
		const { editor, element } = props;
		const { api } = useEditorPlugin(PlaceholderPlugin);
		const input = React.useRef<HTMLInputElement>(null);
		const imageRef = React.useRef<HTMLImageElement>(null);
		const id = element.id as string;

		const { isUploading, progress, uploadFile, uploadingFile } = useUploadFile({
			onUploadComplete: (uploaded) => {
				const path = editor.api.findPath(element);
				if (!path) return;
				editor.tf.withoutSaving(() => {
					editor.tf.removeNodes({ at: path });
					const node = {
						children: [{ text: "" }],
						initialHeight: imageRef.current?.height,
						initialWidth: imageRef.current?.width,
						isUpload: true,
						name: element.mediaType === KEYS.file ? uploaded.name : "",
						placeholderId: id,
						type: element.mediaType ?? KEYS.file,
						url: uploaded.url,
					};
					editor.tf.insertNodes(node, { at: path });
					updateUploadHistory(editor, node);
				});
				api.placeholder.removeUploadingFile(id);
			},
			onUploadError: () => {
				// The person was told; the placeholder goes away and nothing else changes.
				const path = editor.api.findPath(element);
				api.placeholder.removeUploadingFile(id);
				if (path)
					editor.tf.withoutSaving(() => editor.tf.removeNodes({ at: path }));
			},
		});

		const loading = isUploading && uploadingFile;
		const currentContent =
			CONTENT[element.mediaType ?? KEYS.file] ?? CONTENT[KEYS.file];
		const isImage = element.mediaType === KEYS.img;

		const replaceCurrentPlaceholder = React.useCallback(
			(file: File) => {
				api.placeholder.addUploadingFile(id, file);
				void uploadFile(file);
			},
			[api.placeholder, id, uploadFile],
		);

		// Paste and drop put the file in the plugin's map before the placeholder exists; start it once. (React runs
		// effects twice in development.)
		const started = React.useRef(false);
		React.useEffect(() => {
			if (started.current) return;
			started.current = true;
			const file = api.placeholder.getUploadingFile(id);
			if (file) void uploadFile(file);
		}, [api.placeholder, id, uploadFile]);

		return (
			<PlateElement className="my-1" {...props}>
				{(!loading || !isImage) && (
					<button
						className={cn(
							"flex w-full select-none items-center rounded-sm bg-muted p-3 pr-9 text-left hover:bg-primary/10",
						)}
						contentEditable={false}
						onClick={() => !loading && input.current?.click()}
						type="button"
					>
						<span className="relative mr-3 flex text-muted-foreground/80 [&_svg]:size-6">
							{currentContent?.icon}
						</span>
						<span className="whitespace-nowrap text-muted-foreground text-sm">
							<span className="block">
								{loading ? uploadingFile?.name : currentContent?.content}
							</span>
							{loading && !isImage && (
								<span className="mt-1 flex items-center gap-1.5">
									<span>{formatBytes(uploadingFile?.size ?? 0)}</span>
									<span>-</span>
									<span className="flex items-center">
										<Loader2Icon className="mr-1 size-3.5 animate-spin text-muted-foreground" />
										{progress}%
									</span>
								</span>
							)}
						</span>
					</button>
				)}

				{isImage && loading && (
					<ImageProgress
						file={uploadingFile}
						imageRef={imageRef}
						progress={progress}
					/>
				)}

				<input
					accept={currentContent?.accept}
					aria-label="Choose a file to upload"
					className="sr-only"
					multiple
					onChange={(event) => {
						const files = Array.from(event.currentTarget.files ?? []);
						event.currentTarget.value = "";
						const [first, ...rest] = files;
						if (!first) return;
						replaceCurrentPlaceholder(first);
						if (rest.length > 0) {
							editor
								.getTransforms(PlaceholderPlugin)
								.insert.media(rest as unknown as FileList);
						}
					}}
					ref={input}
					tabIndex={-1}
					type="file"
				/>

				{props.children}
			</PlateElement>
		);
	},
);

export function ImageProgress({
	className,
	file,
	imageRef,
	progress = 0,
}: {
	file: File;
	className?: string;
	imageRef?: React.RefObject<HTMLImageElement | null>;
	progress?: number;
}) {
	const [objectUrl, setObjectUrl] = React.useState<string | null>(null);

	React.useEffect(() => {
		// `blob:` pictures are allowed by the panel's CSP (img-src) and only live in this tab until the upload is done.
		const url = URL.createObjectURL(file);
		setObjectUrl(url);
		return () => URL.revokeObjectURL(url);
	}, [file]);

	if (!objectUrl) return null;

	return (
		<div className={cn("relative", className)} contentEditable={false}>
			<img
				alt={file.name}
				className="h-auto w-full rounded-sm object-cover"
				ref={imageRef}
				src={objectUrl}
			/>
			{progress < 100 && (
				<div className="absolute right-1 bottom-1 flex items-center space-x-2 rounded-full bg-black/50 px-1 py-0.5">
					<Loader2Icon className="size-3.5 animate-spin text-white" />
					<span className="font-medium text-white text-xs">
						{Math.round(progress)}%
					</span>
				</div>
			)}
		</div>
	);
}
