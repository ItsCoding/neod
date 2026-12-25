// Text copied from a note with its pictures, pasted into a terminal: a terminal takes only text, so the pictures are
// uploaded like pasted files and their paths go where their `[Image: ...]` lines are (see docs/notes.md). The clipboard
// can come from anywhere, a web page included: its HTML is only read in an inert document, and nothing but `data:`
// pictures of four kinds is taken out of it.
import { NOTE_COPY } from "@neo/shared";
import { pathWord } from "./paste-files";

export type NotePicture = { line: number; file: File };

const SOURCE =
	/^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/;

function decoded(base64: string): Uint8Array<ArrayBuffer> | null {
	try {
		const text = window.atob(base64);
		const bytes = new Uint8Array(text.length);
		for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
		return bytes;
	} catch {
		return null;
	}
}

/** What a paste could not take: pictures of another kind than the four, and those over 10 pictures or 20 MB. */
export type LeftOut = { kind: number; limit: number };

/** The marked pictures of pasted HTML, or null when it has none (the paste is then like any other). */
export function notePaste(
	html: string,
): { pictures: NotePicture[]; leftOut: LeftOut } | null {
	if (!html.includes(NOTE_COPY.LINE_ATTRIBUTE)) return null;
	const doc = new DOMParser().parseFromString(html, "text/html");
	const marked = doc.querySelectorAll(`img[${NOTE_COPY.LINE_ATTRIBUTE}]`);
	if (marked.length === 0) return null;
	const pictures: NotePicture[] = [];
	let size = 0;
	const leftOut: LeftOut = { kind: 0, limit: 0 };
	for (const img of marked) {
		const line = img.getAttribute(NOTE_COPY.LINE_ATTRIBUTE) ?? "";
		const [, type, base64] = SOURCE.exec(img.getAttribute("src") ?? "") ?? [];
		// the size is known before anything is decoded
		const bytes = base64 ? Math.floor((base64.length * 3) / 4) : 0;
		if (!/^\d{1,6}$/.test(line) || !base64) {
			leftOut.kind++;
			continue;
		}
		if (
			pictures.length >= NOTE_COPY.MAX_IMAGES ||
			size + bytes > NOTE_COPY.MAX_BYTES
		) {
			leftOut.limit++;
			continue;
		}
		const data = decoded(base64);
		if (!data) {
			leftOut.kind++;
			continue;
		}
		size += data.length;
		const extension = type === "jpeg" ? "jpg" : type;
		pictures.push({
			line: Number(line),
			file: new File([data], `picture-${pictures.length + 1}.${extension}`, {
				type: `image/${type}`,
			}),
		});
	}
	return { pictures, leftOut };
}

/**
 * The plain text with each picture's line replaced by its path. A line that is not an `[Image: ...]` line stays, and the
 * path goes to the end of the last line, after a space: in a shell without bracketed paste a new line would run what
 * stands before it. No newline at the end: nothing is entered for the owner.
 */
export function withPaths(
	text: string,
	paths: readonly { line: number; path: string }[],
): string {
	const lines = text.replace(/[\r\n]+$/, "").split(/\r\n|\r|\n/);
	const rest: string[] = [];
	for (const { line, path } of paths) {
		if (/^\[Image: [^[\]]*\]$/.test(lines[line] ?? ""))
			lines[line] = pathWord(path);
		else rest.push(pathWord(path));
	}
	if (rest.length > 0) {
		const last = lines.length - 1;
		lines[last] = [lines[last], ...rest].filter(Boolean).join(" ");
	}
	return lines.join("\n");
}
