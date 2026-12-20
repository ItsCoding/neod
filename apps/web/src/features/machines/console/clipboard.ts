import { formatBytes } from "@/lib/format";

/**
 * Clipboard sharing needs a secure context (HTTPS or localhost): `navigator.clipboard` does not exist on a plain-HTTP
 * page such as the panel reached through the Tailscale IP. Without it the console offers typed paste only.
 */
export function clipboardSupported(): boolean {
	return (
		typeof window !== "undefined" &&
		window.isSecureContext === true &&
		typeof navigator !== "undefined" &&
		typeof navigator.clipboard?.writeText === "function" &&
		typeof navigator.clipboard?.readText === "function"
	);
}

export const CLIPBOARD_BANNER =
	"Clipboard sharing needs HTTPS or localhost; typed paste works everywhere.";

/** Writes server cut text to the local clipboard; false when the browser refused. */
export async function writeLocalClipboard(text: string): Promise<boolean> {
	if (!clipboardSupported()) return false;
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		return false;
	}
}

/** Reads the local clipboard; null when it is unsupported, empty or refused. */
export async function readLocalClipboard(): Promise<string | null> {
	if (!clipboardSupported()) return null;
	try {
		const text = await navigator.clipboard.readText();
		return text === "" ? null : text;
	} catch {
		return null;
	}
}

/** The most clipboard text sent to a guest in one go (the VNC cut-text message is one block). */
export const MAX_CLIPBOARD_BYTES = 1024 * 1024;

export const CLIPBOARD_REFUSED =
	"The browser did not allow reading the clipboard; use Paste text instead";
export const CLIPBOARD_EMPTY = "The clipboard has no text";
export const CLIPBOARD_TOO_LARGE = `The clipboard text is larger than ${formatBytes(MAX_CLIPBOARD_BYTES)}; use Paste text for a part of it`;

/** The UTF-8 size of `text` in bytes. */
export const byteLength = (text: string): number =>
	new TextEncoder().encode(text).length;

export type ClipboardRead =
	{ ok: true; text: string } | { ok: false; message: string };

/**
 * Reads the local clipboard for "Send clipboard to the machine". Call it from a click handler only: the browser asks
 * permission (or refuses) on a user gesture, and the console never reads the clipboard by itself (focus, a timer).
 * Refused when the browser says no, when there is no text, and above `MAX_CLIPBOARD_BYTES`.
 */
export async function readClipboardForGuest(): Promise<ClipboardRead> {
	if (!clipboardSupported()) return { ok: false, message: CLIPBOARD_REFUSED };
	let text: string;
	try {
		text = await navigator.clipboard.readText();
	} catch {
		return { ok: false, message: CLIPBOARD_REFUSED };
	}
	if (text === "") return { ok: false, message: CLIPBOARD_EMPTY };
	if (byteLength(text) > MAX_CLIPBOARD_BYTES)
		return { ok: false, message: CLIPBOARD_TOO_LARGE };
	return { ok: true, text };
}
