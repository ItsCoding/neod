// A file attached to a chat. What a file is comes from its bytes alone: the name the
// owner's browser gives and the type the browser claims are never asked. The bounds are here so that every reader agrees.

export const ATTACH = {
	perMessage: 5,
	imageBytes: 2 * 1024 * 1024,
	chatImageBytes: 16 * 1024 * 1024,
	/**
	 * The most pictures a chat holds. Not above `MAX_REQUEST_IMAGES` (80, `messages.ts`: the request bound, under the provider's
	 * 100), so that the attachments alone can never make a request too large and no upload is accepted that a later request would
	 * refuse. The screenshots the Assistant takes count towards the same bound, so a chat that holds this many attachments and then
	 * takes a screenshot ends with `TOO_MANY_SCREENSHOTS` all the same.
	 */
	chatPictures: 80,
	fileBytes: 10 * 1024 * 1024,
	textChars: 100_000,
	nameChars: 120,
	/** A file that no message took within this long is removed by the next upload of its chat. */
	pendingHours: 24,
} as const;

export type AttachmentKind = "png" | "jpeg" | "gif" | "webp" | "pdf" | "text";

/** The sentence for a chat that does not exist. The route answers 404 with it; it says nothing else. */
export const NO_CHAT = "There is no such chat.";

/** A file that is refused. Its message is the sentence the owner is shown. */
export class AttachRefused extends Error {}

const PICTURES: ReadonlySet<AttachmentKind> = new Set<AttachmentKind>([
	"png",
	"jpeg",
	"gif",
	"webp",
]);

/** A picture is shown inline and given to the model as an image; every other kind is a download. */
export const isPicture = (kind: AttachmentKind): boolean => PICTURES.has(kind);

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const GIF87 = Buffer.from("GIF87a", "ascii");
const GIF89 = Buffer.from("GIF89a", "ascii");
const RIFF = Buffer.from("RIFF", "ascii");
const WEBP = Buffer.from("WEBP", "ascii");
const PDF = Buffer.from("%PDF-", "ascii");

/** The type a kind is served as, and the type that is stored with its row. The type of an upload is never used. */
export const MEDIA: Record<AttachmentKind, string> = {
	png: "image/png",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	pdf: "application/pdf",
	text: "text/plain; charset=utf-8",
};

/** The kind of a stored type, or undefined for a type this module did not write. */
export function kindOfMedia(mime: string): AttachmentKind | undefined {
	return (Object.keys(MEDIA) as AttachmentKind[]).find(
		(kind) => MEDIA[kind] === mime,
	);
}

/** True when `head` is at `at` in `bytes`. A buffer comparison: no pattern runs over the file. */
const begins = (bytes: Buffer, head: Buffer, at = 0): boolean =>
	bytes.length >= at + head.length &&
	bytes.subarray(at, at + head.length).equals(head);

/**
 * Text when the whole buffer is valid UTF-8 with no NUL, and at most one control character in a hundred: tab and the line ends do
 * not count. A single pass over the decoded text, with no pattern over the buffer, so its time is linear.
 */
function isText(bytes: Buffer): boolean {
	if (bytes.length === 0 || bytes.includes(0)) return false;
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return false;
	}
	let controls = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (
			(code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
			(code >= 0x7f && code <= 0x9f)
		)
			controls++;
	}
	return controls * 100 <= text.length;
}

/** The kind of a file, from its bytes alone; undefined for anything the Assistant does not take. */
export function sniff(bytes: Buffer): AttachmentKind | undefined {
	if (begins(bytes, PNG)) return "png";
	if (begins(bytes, JPEG)) return "jpeg";
	if (begins(bytes, GIF87) || begins(bytes, GIF89)) return "gif";
	if (begins(bytes, RIFF) && begins(bytes, WEBP, 8)) return "webp";
	if (begins(bytes, PDF)) return "pdf";
	if (isText(bytes)) return "text";
	return undefined;
}

/** A code point that is never shown: a control, a direction or an invisible mark. */
function hidden(code: number): boolean {
	return (
		code < 0x20 ||
		(code >= 0x7f && code <= 0x9f) ||
		code === 0x061c ||
		(code >= 0x200b && code <= 0x200f) ||
		(code >= 0x202a && code <= 0x202e) ||
		code === 0x2060 ||
		(code >= 0x2066 && code <= 0x2069) ||
		code === 0xfeff
	);
}

/**
 * The name a file is kept under: the last path segment, without the marks above, at most 120 characters. "file" when nothing is
 * left. The name is only ever a name: it is never used as a path (the file on disk is named by its id).
 */
export function safeName(given: string): string {
	const segments = String(given).split(/[\\/]/);
	const last = segments[segments.length - 1] ?? "";
	const segment = last === "." || last === ".." ? "" : last;
	let out = "";
	let count = 0;
	for (const ch of segment) {
		const code = ch.codePointAt(0) ?? 0;
		if (hidden(code)) continue;
		out += ch;
		if (++count === ATTACH.nameChars) break;
	}
	return out.trim() || "file";
}
