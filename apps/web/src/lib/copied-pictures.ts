// The last copy of text with its pictures, kept by this browser tab in memory only. A terminal's Ctrl+Shift+V gets only
// the plain text of the clipboard: when that is exactly what was copied, the pictures are taken from here. One copy,
// dropped by the next copy or cut in any neod tab of this browser and when the session ends. The text alone does not say
// which pictures were meant (`[Image: image.png]`), so an older copy must not stay. The other tabs are only told that
// something was copied: nothing of it is sent.

let last: { text: string; html: string } | null = null;

const plain = (text: string) => text.replace(/\r\n?/g, "\n");

export function forgetCopy(): void {
	last = null;
}

const tabs =
	typeof BroadcastChannel === "undefined"
		? null
		: new BroadcastChannel("neo-copied");
if (tabs) {
	tabs.onmessage = forgetCopy;
	// in Node (tests) an open channel keeps the process alive
	(tabs as { unref?: () => void }).unref?.();
}

/** The clipboard is being written: here or in another tab, what was remembered is not on it any more. */
export function clipboardWritten(): void {
	forgetCopy();
	tabs?.postMessage(null);
}

// Capture, so that a copy that brings pictures remembers them after the one before it is forgotten. Listening from the
// start: a tab that never copied pictures has to tell the others too.
if (typeof window !== "undefined") {
	window.addEventListener("copy", clipboardWritten, true);
	window.addEventListener("cut", clipboardWritten, true);
}

export function rememberCopy(text: string, html: string): void {
	last = { text: plain(text), html };
}

/** The HTML of the remembered copy, when `text` is its plain text. */
export function recallCopy(text: string): string | null {
	return last && last.text === plain(text) ? last.html : null;
}
