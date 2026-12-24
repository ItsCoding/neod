// Copying text with its pictures. Slate writes its three kinds into the copy event first; this adds the pictures to it, at
// once, so that it needs no clipboard permission and works without https. The bytes of the selected pictures are fetched
// ahead (the browser has them in its cache) and kept only while they are selected.
import { NOTE_COPY } from "@neo/shared";
import { BlockSelectionPlugin } from "@platejs/selection/react";
import { KEYS } from "platejs";
import { useEditorSelector, usePluginOption } from "platejs/react";
import type * as React from "react";
import { useEffect, useRef } from "react";
import { useNoteEditorEnv } from "./context";
import {
	buildCopy,
	type CopyNode,
	hasOwnPicture,
	type PictureBytes,
} from "./copy-pictures";
import { isOwnFileUrl } from "./embed";

/** Above this many pixels a picture drawn at copy time becomes a JPEG, so that it stays small. */
const PNG_PIXELS = 2_000_000;

type Fetched = { bytes: number; src?: string; name?: string };

const dataUrl = (blob: Blob) =>
	new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(reader.result as string);
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(blob);
	});

/** The name the server sends with a picture. */
function sentName(headers: Headers): string | undefined {
	const found = /filename\*=UTF-8''([^;]+)/.exec(
		headers.get("content-disposition") ?? "",
	);
	try {
		return found?.[1] ? decodeURIComponent(found[1]) : undefined;
	} catch {
		return undefined;
	}
}

async function fetchPicture(url: string): Promise<Fetched | undefined> {
	const response = await fetch(url);
	if (!response.ok) return undefined;
	const blob = await response.blob();
	const name = sentName(response.headers);
	// too large for any copy: its size is kept, so that it is not drawn smaller and taken after all
	if (blob.size > NOTE_COPY.MAX_BYTES) return { bytes: blob.size, name };
	return { bytes: blob.size, name, src: await dataUrl(blob) };
}

/** The picture as the page shows it, drawn now: for a copy that comes before the bytes. */
function drawn(img: HTMLImageElement | null): PictureBytes | null {
	if (!img?.complete || img.naturalWidth === 0) return null;
	const canvas = document.createElement("canvas");
	canvas.width = img.naturalWidth;
	canvas.height = img.naturalHeight;
	const context = canvas.getContext("2d");
	if (!context) return null;
	context.drawImage(img, 0, 0);
	const type =
		canvas.width * canvas.height > PNG_PIXELS ? "image/jpeg" : "image/png";
	const src = canvas.toDataURL(type, 0.9);
	return { src, bytes: Math.floor(((src.length - src.indexOf(",")) * 3) / 4) };
}

function leftOutMessage(tooMany: number, notLoaded: number): string {
	const count = tooMany + notLoaded;
	const why = [
		tooMany > 0 ? "at most 10 pictures and 20 MB per copy" : "",
		notLoaded > 0 ? "not loaded yet" : "",
	]
		.filter(Boolean)
		.join(", ");
	return `${count} ${count === 1 ? "picture was" : "pictures were"} left out of the formatted text: ${why}`;
}

/** The handlers for the element around the editor; they run after Slate's own. */
export function useCopyPictures() {
	const { notify } = useNoteEditorEnv();
	const cache = useRef(new Map<string, Fetched | "pending">());
	const selectedIds = usePluginOption(BlockSelectionPlugin, "selectedIds");

	// The own pictures in the text selection or in the selected blocks, as one string so that it compares.
	const wanted = useEditorSelector(
		(editor) => {
			const image = editor.getType(KEYS.img);
			const urls = new Set<string>();
			const add = (nodes: Iterable<[unknown, unknown]>) => {
				for (const [node] of nodes) {
					const { url } = node as { url?: string };
					if (url && isOwnFileUrl(url)) urls.add(url);
				}
			};
			if (editor.selection) {
				const inVoid = editor.api.some({ match: { type: image } });
				if (editor.api.isExpanded() || inVoid)
					add(editor.api.nodes({ match: { type: image } }));
			}
			if (selectedIds?.size) {
				add(
					editor.api.nodes({
						at: [],
						match: (n, path) =>
							n.type === image &&
							path.some((_, depth) => {
								const above = editor.api.node(path.slice(0, depth + 1));
								return selectedIds.has(above?.[0].id as string);
							}),
					}),
				);
			}
			return [...urls].slice(0, NOTE_COPY.MAX_IMAGES).join("\n");
		},
		[selectedIds],
	);

	useEffect(() => {
		const urls = new Set(wanted ? wanted.split("\n") : []);
		for (const url of cache.current.keys())
			if (!urls.has(url)) cache.current.delete(url);
		for (const url of urls) {
			if (cache.current.has(url)) continue;
			cache.current.set(url, "pending");
			const settle = (found: Fetched | undefined) => {
				// no longer selected: not kept
				if (cache.current.get(url) !== "pending") return;
				if (found) cache.current.set(url, found);
				else cache.current.delete(url);
			};
			fetchPicture(url).then(settle, () => settle(undefined));
		}
	}, [wanted]);

	const onCopy = (event: React.ClipboardEvent<HTMLElement>) => {
		const data = event.clipboardData;
		const encoded = data?.getData("application/x-slate-fragment");
		if (!encoded) return;
		let fragment: CopyNode[];
		try {
			fragment = JSON.parse(decodeURIComponent(window.atob(encoded)));
		} catch {
			return;
		}
		if (!hasOwnPicture(fragment)) return;
		const box = event.currentTarget;
		const made = buildCopy(fragment, encoded, ({ url }) => {
			const kept = cache.current.get(url);
			if (kept && kept !== "pending") {
				// without bytes it is one that is too large
				return { src: kept.src ?? "", bytes: kept.bytes, name: kept.name };
			}
			return drawn(box.querySelector(`img[src="${url}"]`));
		});
		data.setData("text/html", made.html);
		data.setData("text/plain", made.text);
		if (made.tooMany + made.notLoaded > 0)
			notify(leftOutMessage(made.tooMany, made.notLoaded), "info");
	};

	return { onCopy, onCut: onCopy };
}
