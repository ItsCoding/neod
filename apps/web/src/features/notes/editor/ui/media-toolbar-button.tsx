// The Image, File and Embed buttons of the fixed toolbar. Based on the Plate playground template's media button (MIT, see
// THIRD-PARTY-NOTICES.md): its file-picker package and its "insert by URL" for pictures and files are gone (pictures and
// files are uploads to this server), and "Embed" takes a link that must pass the allow-list in `../embed.ts`.
import { PlaceholderPlugin } from "@platejs/media/react";
import { FileUpIcon, ImageIcon, LinkIcon } from "lucide-react";
import { KEYS } from "platejs";
import { useEditorRef } from "platejs/react";
import * as React from "react";

import { embedSrc } from "@/features/notes/editor/embed";
import { Button } from "@/features/notes/editor/ui/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/features/notes/editor/ui/popover";

import { ToolbarButton } from "./toolbar";

/** Upload button: opens the browser's file chooser and hands the files to the editor's upload placeholders. */
export function UploadToolbarButton({
	nodeType,
}: {
	nodeType: typeof KEYS.img | typeof KEYS.file;
}) {
	const editor = useEditorRef();
	const input = React.useRef<HTMLInputElement>(null);
	const image = nodeType === KEYS.img;

	return (
		<>
			<ToolbarButton
				onClick={() => input.current?.click()}
				tooltip={image ? "Upload an image" : "Upload a file"}
			>
				{image ? <ImageIcon /> : <FileUpIcon />}
			</ToolbarButton>
			<input
				accept={image ? "image/*" : undefined}
				aria-label={
					image ? "Choose images to upload" : "Choose files to upload"
				}
				className="sr-only"
				multiple
				onChange={(event) => {
					const files = Array.from(event.currentTarget.files ?? []);
					event.currentTarget.value = "";
					if (files.length > 0) {
						editor
							.getTransforms(PlaceholderPlugin)
							.insert.media(files as unknown as FileList);
						editor.tf.focus();
					}
				}}
				ref={input}
				tabIndex={-1}
				type="file"
			/>
		</>
	);
}

/** Embed button: a link that is shown inside the page when it passes the allow-list, as a plain link otherwise. */
export function EmbedToolbarButton() {
	const editor = useEditorRef();
	const [open, setOpen] = React.useState(false);
	const [url, setUrl] = React.useState("");
	const [error, setError] = React.useState<string | null>(null);

	const insert = () => {
		const value = url.trim();
		if (!/^https?:\/\//i.test(value)) {
			setError("Enter a web address starting with https://");
			return;
		}
		editor.tf.insertNodes({
			children: [{ text: "" }],
			type: KEYS.mediaEmbed,
			url: value,
		});
		setUrl("");
		setError(null);
		setOpen(false);
	};

	return (
		<Popover onOpenChange={setOpen} open={open}>
			<PopoverTrigger asChild>
				<ToolbarButton pressed={open} tooltip="Embed a link">
					<LinkIcon />
				</ToolbarButton>
			</PopoverTrigger>
			<PopoverContent align="start" className="w-80 p-3">
				<form
					className="flex flex-col gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						insert();
					}}
				>
					<label className="font-medium text-sm" htmlFor="notes-embed-url">
						Embed address
					</label>
					<input
						className="h-8 rounded-md border border-input bg-transparent px-2 text-sm"
						id="notes-embed-url"
						onChange={(event) => {
							setUrl(event.target.value);
							setError(null);
						}}
						placeholder="https://"
						type="url"
						value={url}
					/>
					<p className="text-muted-foreground text-xs">
						{url.trim() !== "" && embedSrc(url.trim()) === null
							? "This address is not on neod's list of embeddable sites; it will appear as a plain link."
							: "Only pages of neod's own apps are shown inside the note; other addresses appear as a link."}
					</p>
					{error ? (
						<p className="text-bad text-xs" role="alert">
							{error}
						</p>
					) : null}
					<div className="flex justify-end gap-2">
						<Button onClick={() => setOpen(false)} size="sm" variant="ghost">
							Cancel
						</Button>
						<Button size="sm" type="submit">
							Insert
						</Button>
					</div>
				</form>
			</PopoverContent>
		</Popover>
	);
}
