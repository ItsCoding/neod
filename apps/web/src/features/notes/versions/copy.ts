// Puts blocks of a version on the clipboard the way the editor itself does, so that pasting into a page keeps them as
// blocks; other programs get the HTML or the text, with the pictures inside as a copy from the editor has them.
import { rememberCopy } from "@/lib/copied-pictures";
import { copyText } from "@/lib/hooks";
import {
	buildCopy,
	type CopyNode,
	needsOwnCopy,
	type PictureBytes,
} from "../editor/copy-pictures";
import { leftOutMessage } from "../editor/use-copy-pictures";
import { plainText, withoutIds } from "./model";

/** What Slate reads on paste (`x-slate-fragment`). */
const encoded = (content: readonly unknown[]) =>
	btoa(encodeURIComponent(JSON.stringify(withoutIds(content))));

/**
 * False when the browser took nothing. It goes through the `copy` event, which also works without https (a panel opened
 * by its address on the network), where `navigator.clipboard` does not exist.
 */
export async function copyContent(
	content: readonly unknown[],
	html?: string,
	text: string = plainText(content),
	pictures?: {
		of(node: { url: string }): PictureBytes | null;
		/** Some pictures are not in the formatted text. */
		leftOut(message: string): void;
	},
): Promise<boolean> {
	let taken = false;
	const fill = (event: ClipboardEvent) => {
		const data = event.clipboardData;
		if (!data) return;
		const fragment = encoded(content);
		data.setData("application/x-slate-fragment", fragment);
		const nodes = withoutIds(content) as CopyNode[];
		if (needsOwnCopy(nodes)) {
			const made = buildCopy(nodes, fragment, pictures?.of ?? (() => null));
			data.setData("text/html", made.html);
			data.setData("text/plain", made.text);
			// for a terminal's Ctrl+Shift+V, which gets the text alone
			rememberCopy(made.text, made.html);
			if (made.tooMany + made.notLoaded > 0)
				pictures?.leftOut(leftOutMessage(made.tooMany, made.notLoaded));
		} else {
			data.setData("text/plain", text);
			if (html)
				data.setData(
					"text/html",
					`<div data-slate-fragment="${fragment}">${html}</div>`,
				);
		}
		event.preventDefault();
		// The editor's own handler would answer with whatever is selected.
		event.stopImmediatePropagation();
		taken = true;
	};
	document.addEventListener("copy", fill, true);
	try {
		document.execCommand("copy");
	} catch {
		// Refused: the text alone is tried below.
	} finally {
		document.removeEventListener("copy", fill, true);
	}
	return taken || (await copyText(text));
}
