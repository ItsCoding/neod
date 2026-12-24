// What a picture of a page can be asked to do: copy, download, open large. One list for the block menu, the picture's
// toolbar and the sheet of a long press.

import { openImagePreview } from "@platejs/media/react";
import { Copy, Download, Maximize2 } from "lucide-react";
import type { TImageElement } from "platejs";
import { useEditorRef } from "platejs/react";
import { clipboardWritten } from "@/lib/copied-pictures";
import { useNoteEditorEnv } from "./context";

type Notify = (message: string, kind: "error" | "info" | "success") => void;

/** Browsers take only PNG as a picture: anything else is drawn to a canvas first. */
async function pngOf(url: string): Promise<Blob> {
	const response = await fetch(url);
	if (!response.ok) throw new Error(`The picture answered ${response.status}`);
	const blob = await response.blob();
	if (blob.type === "image/png") return blob;
	const bitmap = await createImageBitmap(blob);
	const canvas = document.createElement("canvas");
	canvas.width = bitmap.width;
	canvas.height = bitmap.height;
	canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
	bitmap.close();
	return new Promise((resolve, reject) =>
		canvas.toBlob(
			(png) => (png ? resolve(png) : reject(new Error("No PNG"))),
			"image/png",
		),
	);
}

/** Puts the picture on the clipboard. `write` is called before anything is awaited, as Safari wants it. */
export async function copyImage(url: string, notify: Notify): Promise<void> {
	if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
		notify(
			"This browser cannot copy pictures here (it needs https). Use Download instead.",
			"error",
		);
		return;
	}
	// The write rejects for a picture that could not be had too; which of the two it was decides what is said.
	let loaded = true;
	const png = pngOf(url);
	png.catch(() => {
		loaded = false;
	});
	try {
		clipboardWritten();
		await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
		notify("Picture copied", "success");
	} catch {
		notify(
			loaded
				? "The browser did not allow copying the picture. Use Download instead."
				: "The picture could not be loaded, so it was not copied.",
			"error",
		);
	}
}

/** A same-origin download. Without a name the one the server sends is used. */
export function downloadImage(url: string, name?: string): void {
	const link = document.createElement("a");
	link.href = url;
	link.setAttribute("download", name ?? "");
	link.rel = "noopener noreferrer";
	document.body.append(link);
	link.click();
	link.remove();
}

/** The three actions of a picture, in the order every menu shows them. */
export function useImageActions() {
	const editor = useEditorRef();
	const { notify } = useNoteEditorEnv();
	return (element: TImageElement) => [
		{
			label: "Copy image",
			icon: Copy,
			run: () => void copyImage(element.url, notify),
		},
		{
			label: "Download",
			icon: Download,
			run: () => downloadImage(element.url, element.name as string | undefined),
		},
		{
			label: "Open large",
			icon: Maximize2,
			run: () => openImagePreview(editor, element),
		},
	];
}
