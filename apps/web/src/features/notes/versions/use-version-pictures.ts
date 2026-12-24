// The pictures of a version, fetched ahead as the editor does for a selection, so that a copy can take their bytes: a mail
// or a document cannot load an address of neod.
import { NOTE_COPY } from "@neo/shared";
import { useCallback, useEffect, useState } from "react";
import type { CopyNode } from "../editor/copy-pictures";
import { isOwnFileUrl } from "../editor/embed";
import { createPictureStore, drawPicture } from "../editor/picture-store";

function ownPictures(
	content: readonly unknown[],
	found = new Set<string>(),
): Set<string> {
	for (const node of content as CopyNode[]) {
		if (node.type === "img" && isOwnFileUrl(node.url ?? ""))
			found.add(node.url as string);
		if (node.children) ownPictures(node.children, found);
	}
	return found;
}

/** The bytes of a picture of `content`; null while they are not there and the page does not show it either. */
export function useVersionPictures(content: readonly unknown[] | undefined) {
	const [store] = useState(createPictureStore);
	const wanted = content
		? [...ownPictures(content)].slice(0, NOTE_COPY.MAX_IMAGES).join("\n")
		: "";
	useEffect(() => {
		store.want(wanted ? wanted.split("\n") : []);
	}, [wanted, store]);
	return useCallback(
		({ url }: { url: string }) =>
			store.get(url) ??
			drawPicture(document.querySelector(`.nt-version-page img[src="${url}"]`)),
		[store],
	);
}
