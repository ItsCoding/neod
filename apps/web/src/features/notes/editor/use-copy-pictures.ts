// Copying text with its pictures. Slate writes its three kinds into the copy event first; this adds the pictures to it, at
// once, so that it needs no clipboard permission and works without https. The bytes of the selected pictures are fetched
// ahead (the browser has them in its cache) and kept only while they are selected.
import { NOTE_COPY } from "@neo/shared";
import { BlockSelectionPlugin } from "@platejs/selection/react";
import { KEYS } from "platejs";
import { useEditorSelector, usePluginOption } from "platejs/react";
import type * as React from "react";
import { useEffect, useState } from "react";
import { rememberCopy } from "@/lib/copied-pictures";
import { useNoteEditorEnv } from "./context";
import { buildCopy, type CopyNode, hasOwnPicture } from "./copy-pictures";
import { isOwnFileUrl } from "./embed";
import { createPictureStore, drawPicture } from "./picture-store";

export function leftOutMessage(tooMany: number, notLoaded: number): string {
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
	const [store] = useState(createPictureStore);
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
		store.want(wanted ? wanted.split("\n") : []);
	}, [wanted, store]);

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
			const kept = store.get(url);
			if (kept) return kept;
			return drawPicture(box.querySelector(`img[src="${url}"]`));
		});
		data.setData("text/html", made.html);
		data.setData("text/plain", made.text);
		// for a terminal's Ctrl+Shift+V, which gets the text alone
		rememberCopy(made.text, made.html);
		if (made.tooMany + made.notLoaded > 0)
			notify(leftOutMessage(made.tooMany, made.notLoaded), "info");
	};

	return { onCopy, onCut: onCopy };
}
