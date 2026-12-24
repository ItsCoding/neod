// The last copy of text with its pictures, kept by this browser tab in memory only. A terminal's Ctrl+Shift+V gets only
// the plain text of the clipboard: when that is exactly what was copied, the pictures are taken from here. One copy,
// dropped by the next copy or cut in the page and when the session ends.

let last: { text: string; html: string } | null = null;
let listening = false;

const plain = (text: string) => text.replace(/\r\n?/g, "\n");

export function forgetCopy(): void {
	last = null;
}

export function rememberCopy(text: string, html: string): void {
	if (!listening) {
		// Capture, so that a copy that brings pictures remembers them after the one before it is forgotten.
		window.addEventListener("copy", forgetCopy, true);
		window.addEventListener("cut", forgetCopy, true);
		listening = true;
	}
	last = { text: plain(text), html };
}

/** The HTML of the remembered copy, when `text` is its plain text. */
export function recallCopy(text: string): string | null {
	return last && last.text === plain(text) ? last.html : null;
}
